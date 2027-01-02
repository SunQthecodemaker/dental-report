// 모바일진단서 — 덴트웹 환자 찾기 중계 (2026-12-27).
//
// 화면(https, GitHub Pages)은 병원 내부망의 덴트웹에 직접 닿을 수 없다.
// 그래서: 화면 → 이 함수 → 표 dentweb_lookups 에 요청 1행 → 본진 연결 프로그램(Realtime 구독)이
// 병원 서버 ortho-calc 의 읽기 전용 /api/search 로 찾고 결과를 그 행에 적음 → 이 함수가 읽어 돌려주고 행을 지운다.
//
// 지킴이:
// - 진단서 앱 주소(github.io)·로컬 개발 화면에서 온 브라우저 요청만 받는다(CORS 도 그 주소만) —
//   직원이 병원 PC 에서 엉뚱한 사이트를 열어도 그 사이트가 결과를 못 읽게.
// - 병원 공인 IP 에서 온 요청만 받는다. 병원 IP = 본진 연결 프로그램이 5분마다 보내는 heartbeat 의 IP
//   (본진은 병원 LAN 에 있으므로 같은 공인 IP 로 나간다. IP 가 바뀌어도 heartbeat 가 따라 바꾼다).
//   x-forwarded-for 는 Supabase 앞단이 덮어쓴다 — 2026-12-27 위조 헤더(1.2.3.4)를 보내도 실제 IP 가 찍힘을 실측.
// - heartbeat 는 secret 키를 apikey 로 보낸 호출만 받는다.
// - 표는 RLS 켜고 정책 없음 → 화면 키(publishable)로는 읽기·쓰기 불가. 이 함수와 본진만 secret 키로 다룬다.
// - IP 마다 1분 30회 제한. 환자 정보는 로그에 찍지 않는다.
// verify_jwt=false (publishable 키는 JWT 가 아니다).

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
function readSecretKey(): string {
  try {
    const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
    const key = raw ? JSON.parse(raw)?.default : null;
    if (typeof key === "string" && key.startsWith("sb_secret_")) return key;
  } catch (_) { /* 없음 */ }
  throw new Error("SUPABASE_SECRET_KEYS.default 없음");
}
const SECRET = readSecretKey();
const db = createClient(SUPABASE_URL, SECRET, { auth: { persistSession: false } });

const HEARTBEAT_ID = "00000000-0000-0000-0000-000000000001";
const HEARTBEAT_STALE_MS = 12 * 60_000; // 본진은 5분마다 보낸다
const WAIT_MS = 12_000;           // 본진 → 병원 서버 조회 제한 6초 + Realtime·DB 왕복 여유
const STALE_ROW_MS = 2 * 60_000;  // 이보다 오래된 요청 행은 무조건 지운다
const RATE_MAX = 30;
const RATE_WINDOW_MS = 60_000;

const ALLOWED_ORIGINS = new Set([
  "https://sunqthecodemaker.github.io",
  "http://localhost:5173",
  "http://localhost:4173",
]);
function corsFor(origin: string | null): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin && ALLOWED_ORIGINS.has(origin) ? origin : "https://sunqthecodemaker.github.io",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
const jsonWith = (cors: Record<string, string>) => (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

async function deleteStaleRows() {
  const { error } = await db.from("dentweb_lookups").delete().eq("kind", "search")
    .lt("created_at", new Date(Date.now() - STALE_ROW_MS).toISOString());
  if (error) console.error("오래된 행 정리 실패:", error.message);
}

function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for") || "";
  return (xff.split(",")[0] || "").trim() || (req.headers.get("x-real-ip") || "").trim();
}

const hits = new Map<string, number[]>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > RATE_MAX;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 이름(한글·영문, 2~20자) 또는 덴트웹 차트번호(숫자 2~10자리)
function cleanQuery(q: unknown): string | null {
  if (typeof q !== "string") return null;
  const s = q.replace(/\s+/g, "").trim();
  if (/^\d{2,10}$/.test(s)) return s;
  if (/^[가-힣a-zA-Z]{2,20}$/.test(s)) return s;
  return null;
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  const cors = corsFor(origin);
  const json = jsonWith(cors);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST 만" }, 405);

  const ip = clientIp(req);
  const body = await req.json().catch(() => null);
  const action = body?.action;

  try {
    // 본진 연결 프로그램의 생존 신호 (secret 키로만)
    if (action === "heartbeat") {
      if (req.headers.get("apikey") !== SECRET) return json({ error: "권한 없음" }, 401);
      const now = new Date().toISOString();
      const { error } = await db.from("dentweb_lookups").upsert({
        id: HEARTBEAT_ID, kind: "heartbeat", client_ip: ip, status: "done", created_at: now, done_at: now,
      });
      if (error) throw error;
      await deleteStaleRows(); // 정상이면 응답 직후 지워져 없다
      return json({ ok: true, ip });
    }

    if (action !== "search") return json({ error: "알 수 없는 요청" }, 400);
    // 브라우저 요청은 진단서 앱 주소에서 온 것만 (Origin 없는 요청은 브라우저 밖 — 아래 IP 검사가 막는다)
    if (origin && !ALLOWED_ORIGINS.has(origin)) return json({ error: "허용되지 않은 화면" }, 403);
    if (!ip || rateLimited(ip)) return json({ error: "잠시 후 다시 찾아 주세요." }, 429);

    // 허락된 직원 로그인만 (2026-12-29 추가 — 병원 IP·앱 주소 제한에 더해)
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "로그인이 필요합니다.", code: "login" }, 401);
    // 부른 사람의 토큰으로 DB 규칙 함수에 묻는다 — 다니는 직원(임시·시험 계정 제외)만 true
    const asUser = createClient(SUPABASE_URL, req.headers.get("apikey") || "", {
      auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data: staff, error: sErr } = await asUser.rpc("is_dental_staff");
    if (sErr || staff !== true) return json({ error: "로그인이 필요합니다.", code: "login" }, 401);

    const q = cleanQuery(body?.q);
    if (!q) return json({ error: "이름 2글자 이상 또는 덴트웹 차트번호를 입력하세요." }, 400);

    const { data: hb, error: hbErr } = await db.from("dentweb_lookups")
      .select("client_ip, created_at").eq("id", HEARTBEAT_ID).maybeSingle();
    if (hbErr) throw hbErr;
    if (!hb || Date.now() - new Date(hb.created_at).getTime() > HEARTBEAT_STALE_MS) {
      return json({ error: "덴트웹 연결 프로그램(본진)이 응답하지 않습니다. 직접 입력해 주세요.", code: "offline" }, 503);
    }
    if (hb.client_ip !== ip) {
      return json({ error: "덴트웹 찾기는 병원 안 PC 에서만 됩니다. 직접 입력해 주세요.", code: "outside" }, 403);
    }

    await deleteStaleRows();
    const { data: row, error: insErr } = await db.from("dentweb_lookups")
      .insert({ kind: "search", query: q, client_ip: ip }).select("id").single();
    if (insErr) throw insErr;

    const until = Date.now() + WAIT_MS;
    let done: { status: string; result: unknown; error: string | null } | null = null;
    try {
      while (Date.now() < until) {
        await sleep(250);
        const { data } = await db.from("dentweb_lookups").select("status, result, error").eq("id", row.id).maybeSingle();
        if (data && (data.status === "done" || data.status === "error")) { done = data; break; }
      }
    } finally {
      const { error: delErr } = await db.from("dentweb_lookups").delete().eq("id", row.id);
      if (delErr) console.error("요청 행 삭제 실패(다음 호출 때 정리):", delErr.message);
    }

    if (!done) return json({ error: "덴트웹 응답이 늦습니다. 잠시 후 다시 찾아 주세요.", code: "timeout" }, 504);
    if (done.status === "error") return json({ error: done.error || "덴트웹 조회 실패" }, 502);
    console.log(`search ok n=${Array.isArray((done.result as any)?.patients) ? (done.result as any).patients.length : "?"}`);
    return json(done.result);
  } catch (e) {
    console.error("dentweb-lookup 오류:", (e as Error)?.message || e);
    return json({ error: "덴트웹 찾기 중 오류가 났습니다." }, 500);
  }
});
