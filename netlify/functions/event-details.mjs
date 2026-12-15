import { z } from "zod";

const BASE = "https://visiteskilstuna.se";
const MAX_PARALLEL = 3;
export const eventIds = z.array(z.string().regex(/^5\.[a-f0-9]{1,64}$/i))
  .min(1).max(8)
  .describe("1–8 evenemangs-id från hamta_evenemang. Dubbletter hämtas bara en gång.");

function link(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim(), BASE);
    return ["https:", "http:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function detail(event, id) {
  if (event?.id !== id) throw new Error("Fel eller saknat evenemangs-id");
  const { info, image, title, description } = event;
  const url = link(event.url || event.uri);
  // A list hit has a shortened description but no detail fields.
  if (!title?.trim() || !info?.start || !url || !description?.trim() ||
      !("ingress" in event || "ticketInfo" in info || "organizer" in info)) {
    throw new Error("Ofullständigt detaljsvar");
  }
  const place = info.location;
  return {
    id, title, url, description,
    start: info.start, end: info.end ?? null,
    location: place?.name ?? null,
    address: place?.address?.visitingAddress || null,
    area: place?.area || null,
    categories: Array.isArray(info.categories) ? info.categories : [],
    organizer: info.organizer?.name || null,
    organizer_url: link(info.organizer?.link),
    ticket_info: info.ticketInfo || null,
    ticket_url: link(info.ticket),
    facebook_url: link(info.facebook),
    image_url: link(image?.src),
    image_alt: image?.alt || null,
  };
}

async function getDetail(id, fetchImpl, deadline) {
  // Retry only transient errors, within the original batch deadline.
  try {
    return await requestDetail(id, fetchImpl, deadline);
  } catch (error) {
    if (deadline.aborted || !(error.name === "TimeoutError" ||
        error.message === "fetch failed" || /^HTTP (502|503|504)$/.test(error.message))) {
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 300));
    deadline.throwIfAborted();
    return requestDetail(id, fetchImpl, deadline);
  }
}

async function requestDetail(id, fetchImpl, deadline) {
  const url = new URL("/rest-api/Evenemang/event", BASE);
  url.searchParams.set("id", id);
  const response = await fetchImpl(url.href, {
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.any([deadline, AbortSignal.timeout(10000)]),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  let event;
  try {
    event = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("Ogiltigt JSON-svar");
    throw error;
  }
  return detail(event, id);
}

export async function fetchEventDetails({ ids }, { fetchImpl = fetch } = {}) {
  const unique = [...new Set(eventIds.parse(ids))];
  const deadline = AbortSignal.timeout(25000);
  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < unique.length) {
      const index = cursor++;
      const id = unique[index];
      try {
        deadline.throwIfAborted();
        results[index] = { event: await getDetail(id, fetchImpl, deadline) };
      } catch (error) {
        const reason = error.name === "TimeoutError" ? "Tidsgränsen överskreds" : error.message;
        results[index] = { failure: { id, reason } };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, unique.length) }, worker));
  const failures = results.filter(r => r.failure).map(r => r.failure);
  const meta = { requested: unique.length, retrieved_at: new Date().toISOString() };
  if (failures.length) {
    return {
      status: "blocked", complete: false, meta, failures,
      error: "Detaljhämtningen är ofullständig. Kontrollera angivna id och försök igen.",
    };
  }
  return { status: "ok", complete: true, meta, events: results.map(r => r.event) };
}
