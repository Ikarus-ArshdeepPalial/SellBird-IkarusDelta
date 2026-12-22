"""Standing orders: what Sellbird may find on its own (sellbird/standing_orders.py).

The limits are the point, so most tests try to get past them: a search over
the weekly budget, from a source the person didn't allow, past the day's
count, from the agent when it isn't allowed, or approved by anyone but the
person. Every name here is made up.
"""

import json

import pytest

import sellbird.dashboard as dash
from sellbird import standing_orders as so
from sellbird.collectors import discover as D
from tests.test_agent_pane_and_cards import _browser, _pane_headers, fresh_panes  # noqa: F401
from tests.test_dashboard_signals import client  # noqa: F401  (fixture)
from tests.test_discover import FakeProvider, biz, config, offline, register, state  # noqa: F401
from tests.test_suite_screens import agent  # noqa: F401  (fixture)

ON = {"enabled": True, "providers": ["fake"], "max_spend_per_week": 0.0,
      "max_new_companies_per_day": 30, "min_untouched_companies": 50,
      "ask_before_each_run": False, "agent_may_start": True}


async def _on(state, **changes):
    return await so.save(state, {**ON, **changes}, "user")


# ── Reading and saving ──


def test_orders_are_off_until_the_person_turns_them_on():
    assert so.Orders().enabled is False


@pytest.mark.parametrize("bad,words", [
    ({"enabled": "yes"}, "true or false"),
    ({"providers": []}, "at least one source"),
    ({"providers": ["nowhere"]}, "Unknown source"),
    ({"max_spend_per_week": -1}, "between"),
    ({"max_spend_per_week": 10_000}, "between"),
    ({"max_new_companies_per_day": 0}, "between"),
    ({"max_new_companies_per_day": True}, "a number"),
])
def test_bad_orders_are_refused_with_the_reason(bad, words):
    with pytest.raises(so.OrdersError, match=words):
        so.parse({**ON, "providers": ["osm"], **bad})


@pytest.mark.asyncio
async def test_unreadable_stored_orders_count_as_off(state):  # noqa: F811
    await state.set_setting(so.ORDERS_KEY, "{not json")
    assert (await so.load(state)).enabled is False
    await state.set_setting(so.ORDERS_KEY, json.dumps({**ON, "providers": ["gone"]}))
    assert (await so.load(state)).enabled is False


@pytest.mark.asyncio
async def test_turning_them_on_is_recorded(state, register):  # noqa: F811
    register(FakeProvider([]))
    await _on(state)
    assert (await so.load(state)).confirmed_at


# ── Deciding ──


@pytest.mark.asyncio
async def test_a_free_search_inside_the_limits_runs(state, config, register):  # noqa: F811
    register(FakeProvider([]))
    orders = await _on(state)
    d = await so.decide(state, config, orders, "fake", so.BY_AGENT, {})
    assert d.action == "run" and d.max_spend == 0.0 and d.max_new == 30


@pytest.mark.asyncio
async def test_off_or_agent_not_allowed_is_refused(state, config, register):  # noqa: F811
    register(FakeProvider([]))
    d = await so.decide(state, config, so.Orders(), "fake", so.BY_AGENT, {})
    assert d.action == "refuse"
    orders = await _on(state, agent_may_start=False)
    assert (await so.decide(state, config, orders, "fake", so.BY_AGENT, {})).action == "refuse"
    assert (await so.decide(state, config, orders, "fake", so.BY_ENGINE, {})).action == "run"


@pytest.mark.asyncio
async def test_a_paid_search_over_the_budget_becomes_a_request(state, config, register):  # noqa: F811
    register(FakeProvider([], per_query_cost=1.0))
    orders = await _on(state, max_spend_per_week=0.5)
    d = await so.decide(state, config, orders, "fake", so.BY_AGENT, {})
    assert d.action == "request" and "weekly budget" in d.reason


@pytest.mark.asyncio
async def test_a_source_not_allowed_becomes_a_request(state, config, register):  # noqa: F811
    register(FakeProvider([]))
    other = FakeProvider([])
    other.key = "other"
    register(other)
    orders = await _on(state)
    d = await so.decide(state, config, orders, "other", so.BY_AGENT, {})
    # Names keep their capitals: "Fake", not "fake".
    assert d.action == "request" and d.reason.startswith("Fake isn't one of the sources you allowed")


@pytest.mark.asyncio
async def test_asking_every_time_turns_every_search_into_a_request(state, config, register):  # noqa: F811
    register(FakeProvider([]))
    orders = await _on(state, ask_before_each_run=True)
    d = await so.decide(state, config, orders, "fake", so.BY_ENGINE, {})
    assert d.action == "request" and "approve every search" in d.reason


@pytest.mark.asyncio
async def test_the_days_limit_counts_companies_already_found(state, config, register, monkeypatch):  # noqa: F811
    register(FakeProvider([]))
    orders = await _on(state, max_new_companies_per_day=5)

    async def five():
        return 5
    monkeypatch.setattr(state, "count_new_companies_today", five)
    d = await so.decide(state, config, orders, "fake", so.BY_AGENT, {})
    assert d.action == "request" and d.reason == "Today's limit of 5 new companies is reached."


@pytest.mark.asyncio
async def test_only_runs_under_standing_orders_use_up_the_budget(state):  # noqa: F811
    for by in ("engine", "agent", "request", ""):
        run = await state.start_run("discover", provider="fake",
                                    params={"by": by} if by else {})
        await state.finish_run(run, cost_usd=1.0)
    # The engine's and the agent's count; an approved request and a search
    # the person ran by hand don't.
    assert await state.discovery_spend_since(7, so.COUNTED_TOWARD_BUDGET) == 2.0


# ── The run itself honours the day's limit ──


@pytest.mark.asyncio
async def test_discovery_stops_at_the_new_company_limit(state, config, register):  # noqa: F811
    fake = register(FakeProvider([[biz(domain=f"{c}{i}.example") for i in range(3)]
                                  for c in "abcdef"]))
    q = [D.DiscoveryQuery(term="roofer", location=c) for c in "abcdef"]
    report = await D.run_discovery(state, config, "fake", q, max_new_companies=4,
                                   started_by="engine")
    assert report.new_companies == 4
    assert report.stopped == "new-company limit reached" and fake.calls < 6
    run = (await state.get_runs(1))[0]
    assert json.loads(run["params_json"])["by"] == "engine"


# ── Requests ──


@pytest.mark.asyncio
async def test_asking_again_updates_the_request_instead_of_piling_up(state, config, register):  # noqa: F811
    register(FakeProvider([], per_query_cost=1.0))
    orders = await _on(state)
    for _ in range(3):
        d = await so.decide(state, config, orders, "fake", so.BY_AGENT, {})
        await so.add_request(state, d, so.BY_AGENT)
    pending = [r for r in await so.list_requests(state) if r["status"] == "pending"]
    assert len(pending) == 1


@pytest.mark.asyncio
async def test_a_request_is_answered_once(state, config, register):  # noqa: F811
    register(FakeProvider([], per_query_cost=1.0))
    d = await so.decide(state, config, await _on(state), "fake", so.BY_AGENT, {})
    entry = await so.add_request(state, d, so.BY_AGENT)
    await so.answer_request(state, entry["id"], False, "user")
    with pytest.raises(so.OrdersError, match="already rejected"):
        await so.answer_request(state, entry["id"], True, "user")


@pytest.mark.asyncio
async def test_an_approved_request_may_spend_a_little_over_its_estimate_and_no_more(state, config, register):  # noqa: F811
    register(FakeProvider([], per_query_cost=1.0))
    d = await so.decide(state, config, await _on(state), "fake", so.BY_AGENT, {})
    entry = await so.add_request(state, d, so.BY_AGENT)
    plan, cap, _ = so.approved_run_args(config, entry)
    assert cap == round(entry["estimate"] * so.APPROVED_SPEND_MARGIN, 4)
    assert plan.estimate <= cap


@pytest.mark.asyncio
async def test_an_approved_search_keeps_the_days_limit_on_new_companies(state, config, register):  # noqa: F811
    register(FakeProvider([], per_query_cost=0.0))
    orders = await _on(state, ask_before_each_run=True, max_new_companies_per_day=10)
    d = await so.decide(state, config, orders, "fake", so.BY_AGENT, {})
    assert d.action == "request"
    entry = await so.add_request(state, d, so.BY_AGENT)
    plan, _, max_new = so.approved_run_args(config, entry)
    assert entry["max_new"] == 10 and max_new == 10
    assert all(q.limit <= 10 for q in plan.queries)


# ── The engine ──


@pytest.fixture
def ran(monkeypatch):
    calls = []

    async def fake_run(state, config, provider, queries, **kw):
        calls.append({"provider": provider, **kw})
        from sellbird.pipeline import PipelineReport
        return PipelineReport(discover={"new_companies": 3, "actual_cost": 0.0})
    monkeypatch.setattr("sellbird.pipeline.run_prospecting", fake_run)
    return calls


@pytest.mark.asyncio
async def test_the_engine_does_nothing_while_orders_are_off(state, config, ran):  # noqa: F811
    assert await so.tick(state, config, {}) is None and ran == []


@pytest.mark.asyncio
async def test_the_engine_searches_once_a_day_when_the_list_runs_low(state, config, register, ran):  # noqa: F811
    register(FakeProvider([]))
    await _on(state)
    out = await so.tick(state, config, {})
    assert out["ran"] == "fake"
    assert ran[0]["started_by"] == "engine" and ran[0]["profile"] is False
    assert ran[0]["max_new_companies"] == 30 and ran[0]["max_spend"] == 0.0
    assert await so.tick(state, config, {}) is None          # not twice in a day
    assert len(ran) == 1


@pytest.mark.asyncio
async def test_the_engine_waits_while_there_is_enough_to_work_on(state, config, register, ran, monkeypatch):  # noqa: F811
    register(FakeProvider([]))
    await _on(state, min_untouched_companies=10)

    async def plenty():
        return 10
    monkeypatch.setattr(state, "count_untouched_companies", plenty)
    assert await so.tick(state, config, {}) is None and ran == []


@pytest.mark.asyncio
async def test_a_stop_pressed_earlier_does_not_switch_searching_off(state, config, register, ran):  # noqa: F811
    """Stop ends the run going then. Whether Sellbird may search is the
    orders' Turn on / Turn off, never a Stop someone pressed earlier."""
    register(FakeProvider([]))
    await _on(state)
    await state.request_stop()
    assert await so.tick(state, config, {}) is not None and ran


@pytest.mark.asyncio
async def test_the_engine_files_a_request_instead_of_overspending(state, config, register, ran):  # noqa: F811
    register(FakeProvider([], per_query_cost=1.0))
    await _on(state)
    out = await so.tick(state, config, {})
    assert out["requested"] and ran == []


# ── Through the dashboard: who may do what ──


@pytest.fixture
def launched(monkeypatch, register):  # noqa: F811
    register(FakeProvider([]))
    calls = []
    monkeypatch.setattr(dash, "_launch_discovery",
                        lambda state, config, provider, queries, max_spend, **kw:
                        calls.append({"provider": provider, "max_spend": max_spend, **kw}))
    monkeypatch.setattr(dash, "_discovery_task", None)
    return calls


def test_only_the_person_sets_standing_orders(client, agent, launched):  # noqa: F811
    assert agent.post("/api/standing-orders", json=ON).status_code == 403
    h = _pane_headers(agent)
    with _browser() as http:
        assert http.post("/api/standing-orders", json=ON, headers=h).status_code == 403
    assert client.post("/api/standing-orders", json=ON).json()["success"]
    assert agent.get("/api/standing-orders").json()["orders"]["enabled"] is True


def test_an_empty_body_never_resets_the_orders(client, launched):  # noqa: F811
    client.post("/api/standing-orders", json=ON)
    assert client.post("/api/standing-orders", json={}).status_code == 400
    assert client.get("/api/standing-orders").json()["orders"]["enabled"] is True


def test_the_agent_cannot_search_while_orders_are_off(client, agent, launched):  # noqa: F811
    out = agent.post("/api/discover/agent-run", json={})
    assert out.status_code == 403 and launched == []


def test_the_agent_starts_a_search_inside_the_limits(client, agent, launched):  # noqa: F811
    client.post("/api/standing-orders", json=ON)
    out = agent.post("/api/discover/agent-run", json={}).json()
    assert out["started"] is True and launched[0]["started_by"] == "agent"
    assert launched[0]["max_new"] == 30 and launched[0]["max_spend"] == 0.0


def test_a_search_outside_the_limits_waits_and_only_the_person_approves_it(client, agent, launched):  # noqa: F811
    client.post("/api/standing-orders", json={**ON, "ask_before_each_run": True})
    out = agent.post("/api/discover/agent-run", json={}).json()
    assert out["started"] is False and launched == []
    rid = out["requested"]
    assert agent.post(f"/api/discover/requests/{rid}/approve").status_code == 403
    h = _pane_headers(agent)
    with _browser() as http:
        assert http.post(f"/api/discover/requests/{rid}/approve", headers=h).status_code == 403
    assert launched == []
    assert client.post(f"/api/discover/requests/{rid}/approve").json()["status"] == "approved"
    assert launched[0]["started_by"] == "request"
    # Once answered, it can't be approved again.
    assert client.post(f"/api/discover/requests/{rid}/approve").status_code == 409


def test_the_agent_cannot_reject_either_but_a_pane_can(client, agent, launched):  # noqa: F811
    client.post("/api/standing-orders", json={**ON, "ask_before_each_run": True})
    rid = agent.post("/api/discover/agent-run", json={}).json()["requested"]
    assert agent.post(f"/api/discover/requests/{rid}/reject").status_code == 403
    h = _pane_headers(agent)
    with _browser() as http:
        assert http.post(f"/api/discover/requests/{rid}/reject", headers=h).json()["status"] == "rejected"


# ── More than one source ──


class _Second(FakeProvider):
    key = "fake2"
    label = "Fake two"


class _Paid(FakeProvider):
    key = "paid"
    label = "Paid"


@pytest.mark.asyncio
async def test_a_search_moves_to_the_next_source_and_the_day_limit_holds_across_them(state, config, register):  # noqa: F811
    from sellbird.pipeline import run_prospecting
    register(FakeProvider([[biz(domain=f"a{i}.example") for i in range(2)]]))
    second = register(_Second([[biz(domain=f"b{i}.example") for i in range(5)]]))
    q = [D.DiscoveryQuery(term="roofer", location="Springfield")]
    report = await run_prospecting(state, config, "fake", q, max_spend=0.0, profile=False,
                                   max_new_companies=4, also=["fake2"])
    found = report.discover
    assert found["new_companies"] == 4 and second.calls == 1
    assert [(s["provider"], s["new_companies"]) for s in found["sources"]] == [("fake", 2), ("fake2", 2)]


@pytest.mark.asyncio
async def test_the_next_source_only_gets_the_money_left(state, config, register):  # noqa: F811
    from sellbird.pipeline import run_prospecting
    register(FakeProvider([[biz(domain="a.example")]], per_query_cost=0.6))
    paid = register(_Paid([[biz(domain="b.example")]], per_query_cost=0.6))
    q = [D.DiscoveryQuery(term="roofer", location="Springfield")]
    report = await run_prospecting(state, config, "fake", q, max_spend=1.0, profile=False,
                                   also=["paid"])
    # 0.60 spent, 0.40 left: the paid source's 0.60 estimate is over it, so it never calls.
    assert paid.calls == 0 and report.discover["actual_cost"] == pytest.approx(0.6)


def test_sources_go_in_the_persons_own_order(register):  # noqa: F811
    register(FakeProvider([]))
    register(_Second([]))
    register(_Paid([], per_query_cost=0.5))
    orders = so.parse({**ON, "providers": ["paid", "fake", "fake2"]})
    assert so.ready_sources(orders, {}) == ["paid", "fake", "fake2"]
    # What's picked on Find businesses no longer changes it.
    assert so.ready_sources(orders, {}, picked="fake2") == ["paid", "fake", "fake2"]


@pytest.mark.asyncio
async def test_the_order_searches_had_is_kept_once_as_theirs(state, register):  # noqa: F811
    register(FakeProvider([]))
    register(_Second([]))
    register(_Paid([], per_query_cost=0.5))
    await state.set_setting(so.ORDERS_KEY, json.dumps({**ON, "providers": ["paid", "fake", "fake2"]}))
    await state.set_setting(so.PICKED_KEY, "fake2")
    assert (await so.load(state)).providers == ["fake2", "fake", "paid"]     # picked, free, paid: as before
    await state.set_setting(so.PICKED_KEY, "fake")
    assert (await so.load(state)).providers == ["fake2", "fake", "paid"]     # written down once
    await so.save(state, {**ON, "providers": ["paid", "fake"]}, "user")
    assert (await so.load(state)).providers == ["paid", "fake"]


@pytest.mark.asyncio
async def test_a_source_can_bring_its_own_searches(state, config, register):  # noqa: F811
    from sellbird.pipeline import run_prospecting
    register(FakeProvider([[]]))
    second = register(_Second([[biz(domain="b.example")]]))
    q = [D.DiscoveryQuery(term="roofer", location="Springfield")]
    own = [D.DiscoveryQuery(term="roofer", location="Shelbyville")]
    report = await run_prospecting(state, config, "fake", q, max_spend=0.0, profile=False,
                                   max_new_companies=3, also=[("fake2", own)])
    assert second.calls == 1 and report.discover["new_companies"] == 1


def test_a_plan_with_several_sources_costs_from_the_first_to_all_of_them(config, register):  # noqa: F811
    register(FakeProvider([]))
    register(_Paid([], per_query_cost=0.5))
    p = dash._plan_sources(config, ["fake", "paid"], 20, [], "")
    assert [r["provider"] for r in p["runs"]] == ["fake", "paid"]
    assert p["cost_least"] == 0 and p["cost_most"] == pytest.approx(p["runs"][1]["estimated_cost"]) and p["cost_most"] > 0
    first_paid = dash._plan_sources(config, ["paid", "fake"], 20, [], "")
    assert first_paid["cost_least"] == first_paid["cost_most"] > 0


# ── A source that can't search what you sell to never starts ──


class CantSearch(FakeProvider):
    def cant_search(self, query):
        return True


def test_openstreetmap_says_up_front_what_it_cant_search():
    plumbers = D.DiscoveryQuery(term="plumber", location="Springfield")
    saunas = D.DiscoveryQuery(term="Sauna product manufacturing", location="Springfield")
    ok, skipped = D.split_searchable("osm", [plumbers, saunas, saunas])
    assert ok == [plumbers] and skipped == ["Sauna product manufacturing"]


@pytest.mark.asyncio
async def test_a_search_nothing_can_answer_is_refused_before_it_starts(state, config, register):  # noqa: F811
    register(CantSearch([]))
    d = await so.decide(state, config, await _on(state), "fake", so.BY_AGENT, {})
    assert d.action == "refuse" and "Nothing was started" in d.reason


@pytest.mark.asyncio
async def test_run_discovery_itself_never_runs_what_the_source_cant_search(state, config, register):  # noqa: F811
    provider = CantSearch([])
    register(provider)
    report = await D.run_discovery(state, config, "fake", max_spend=1.0)
    assert report.stopped == "nothing this source can search" and provider.calls == 0


# ── Over the limit: said before anything starts ──


def test_the_agent_is_told_the_limit_instead_of_finding_fewer(client, agent, launched):  # noqa: F811
    client.post("/api/standing-orders", json={**ON, "max_new_companies_per_day": 20})
    out = agent.post("/api/discover/agent-run", json={"count": 1000})
    assert out.status_code == 403 and launched == []
    assert "20 left of 20 a day" in out.json()["message"]
    out = agent.post("/api/discover/agent-run", json={"count": 15}).json()
    assert out["started"] is True and launched[0]["max_new"] == 15


def test_a_plan_may_go_past_the_limit_and_says_so(client, launched):  # noqa: F811
    client.post("/api/standing-orders", json={**ON, "max_new_companies_per_day": 20})
    plan = client.post("/api/discover/plan", json={"provider": "fake", "count": 1000}).json()
    assert plan["over_limit"] is True and plan["new_left_today"] == 20 and launched == []
    assert plan["query_count"] >= 1 and plan["per_search"] >= 1


def test_a_run_from_the_dashboard_keeps_to_todays_limit(client, launched):  # noqa: F811
    client.post("/api/standing-orders", json={**ON, "max_new_companies_per_day": 20})
    out = client.post("/api/discover/run", json={"provider": "fake", "count": 1000})
    assert out.status_code == 409 and out.json()["over_limit"] is True and launched == []
    out = client.post("/api/discover/run", json={"provider": "fake", "count": 20}).json()
    assert out["success"] is True and launched[0]["max_new"] == 20
