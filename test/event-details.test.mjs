import test from "node:test";
import assert from "node:assert/strict";
import { fetchEventDetails } from "../netlify/functions/event-details.mjs";
import handler from "../netlify/functions/mcp.mjs";

const ids = ["5.abc", "5.def"];
const event = id => ({
  id, title: "Test", uri: "/evenemang/test", description: "Lång text ".repeat(80),
  ingress: "<p>Innehåll</p>", relatedEvents: [{}],
  info: {
    start: "2026-12-19 10:00", ticketInfo: "Från 6 år", ticket: "https://example.org/kop",
    organizer: { name: "Föreningen", mail: "test@example.org" },
    location: { name: "Hallen", area: "Centrum", address: { visitingAddress: "Gatan 1" } },
  },
});

test("avvisar ogiltiga id och för stora grupper före hämtning", async () => {
  const fetchImpl = () => assert.fail();
  for (const bad of [[], ["https://example.org"], ["5.abc&x=1"], Array(9).fill(ids[0])]) {
    await assert.rejects(fetchEventDetails({ ids: bad }, { fetchImpl }), { name: "ZodError" });
  }
});

test("hämtar unika detaljer i beställningsordning utan onödig kontaktdata", async () => {
  const calls = [];
  const result = await fetchEventDetails({ ids: [...ids, ids[0]] }, {
    fetchImpl: async (url) => {
      calls.push(url);
      const id = new URL(url).searchParams.get("id");
      if (id === ids[0]) await new Promise(resolve => setTimeout(resolve, 10));
      return Response.json(event(id));
    },
  });
  assert.deepEqual(calls, ids.map(id => "https://visiteskilstuna.se/rest-api/Evenemang/event?id=" + id));
  assert.equal(result.complete, true);
  assert.deepEqual(result.events.map(x => x.id), ids);
  const first = result.events[0];
  assert.equal(first.description, event(first.id).description);
  assert.equal(first.ticket_info, "Från 6 år");
  assert.equal(first.address, "Gatan 1");
  assert.equal(first.organizer, "Föreningen");
  assert.equal(first.image_url, null);
  assert.doesNotMatch(JSON.stringify(result), /test@example|relatedEvents|<p>/);
});

for (const [reason, bad] of [
  ["HTTP 404", () => new Response(null, { status: 404 })],
  ["Ogiltigt JSON-svar", () => new Response("<html>")],
  ["Fel eller saknat evenemangs-id", () => Response.json(event(ids[0]))],
  ["Ofullständigt detaljsvar", () => Response.json({ ...event(ids[1]), ingress: undefined, info: { start: "2026-12-19 10:00" } })],
  ["Tidsgränsen överskreds", () => { throw new DOMException("timeout", "TimeoutError"); }],
]) {
  test("stoppar hela urvalet vid " + reason, async () => {
    const result = await fetchEventDetails({ ids }, {
      fetchImpl: async url => url.endsWith(ids[0]) ? Response.json(event(ids[0])) : bad(),
    });
    assert.equal(result.complete, false);
    assert.deepEqual(result.failures, [{ id: ids[1], reason }]);
    assert.equal(result.events, undefined);
  });
}

test("gör ett omförsök för endast det id som fick timeout", async () => {
  const calls = [];
  const result = await fetchEventDetails({ ids }, {
    fetchImpl: async url => {
      const id = new URL(url).searchParams.get("id");
      calls.push(id);
      if (id === ids[1] && calls.length === 2) throw new DOMException("timeout", "TimeoutError");
      return Response.json(event(id));
    },
  });
  assert.equal(result.complete, true);
  assert.deepEqual(calls, [...ids, ids[1]]);
});

async function rpc(method, params = {}) {
  const res = await handler(new Request("https://example.org/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.result, JSON.stringify(body.error));
  return body.result;
}

test("MCP listar båda verktyg och returnerar strukturerade detaljer", async t => {
  const { tools } = await rpc("tools/list");
  const name = "hamta_evenemangsdetaljer";
  assert.ok(tools.some(x => x.name === "hamta_evenemang"));
  assert.equal(tools.find(x => x.name === name).annotations.readOnlyHint, true);
  t.mock.method(globalThis, "fetch", async () => Response.json(event(ids[0])));
  const call = ids => rpc("tools/call", { name, arguments: { ids } });
  assert.equal((await call([])).isError, true);
  assert.equal((await call([ids[0]])).structuredContent.events[0].title, "Test");
  const failed = await call(ids);
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.complete, false);
});

test("live via MCP: lista och detaljer har samma id och titel", {
  skip: !process.env.EVENTS_LIVE_DATE,
}, async () => {
  const start = process.env.EVENTS_LIVE_DATE;
  const end = process.env.EVENTS_LIVE_END || start;
  const call = async (name, args) => {
    const result = await rpc("tools/call", { name, arguments: args });
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent?.failures || result.content));
    assert.equal(result.structuredContent.complete, true);
    return result.structuredContent.events;
  };
  const list = await call("hamta_evenemang", { start, end });
  assert.ok(list.length, "Välj en period med evenemang");
  const selected = list.slice(0, 8);
  const details = await call("hamta_evenemangsdetaljer", { ids: selected.map(e => e.id) });
  assert.deepEqual(details.map(e => e.id), selected.map(e => e.id));
  for (const [i, d] of details.entries()) {
    assert.equal(d.title, selected[i].title);
    assert.ok(d.description.trim());
    console.log(d.title, selected[i].description.length, d.description.length);
  }
});
