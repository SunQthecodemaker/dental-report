// 직원 로그인 (직원 앱·모바일진단서·PS케어 공용) — 이름+비밀번호를 DB 에서 확인하고 Supabase 세션을 준다. 2027-01-02
// - 비밀번호 정본은 employees 한 곳. Supabase 계정은 세션 발급용으로만 첫 로그인 때 자동으로 만든다.
// - 틀린 횟수 제한·처음 값(1234 등) 처리 = DB 함수 staff_login_check. 병원 안/밖은 본진 heartbeat 의 IP 로 나눈다.
// - 비밀번호·토큰은 로그에 찍지 않는다. verify_jwt=false (로그인 전 호출).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const SECRET = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}")?.default as string;
if (!SECRET?.startsWith("sb_secret_")) throw new Error("SUPABASE_SECRET_KEYS.default 없음");
const noSession = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(URL_, SECRET, noSession);

const ORIGINS = new Set(["https://sunqthecodemaker.github.io", "http://localhost:5173", "http://localhost:4173"]);
const MSG: Record<string, string> = {
  bad: "이름 또는 비밀번호가 맞지 않습니다.",
  locked: "여러 번 틀려서 잠시 막혔습니다. 조금 뒤에 다시 해 주세요.",
  left: "퇴사 처리된 계정입니다.",
  admin_email: "원장님은 이메일로 로그인해 주세요.",
  weak_outside: "처음 비밀번호는 병원 안에서만 쓸 수 있습니다. 병원에서 새 비밀번호를 정하거나 [비밀번호 잊으셨나요?]를 눌러 주세요.",
  need_new_password: "새 비밀번호를 정해 주세요.",
  new_password_weak: "새 비밀번호는 6자 이상으로, 1234·111111 같은 쉬운 번호는 피해 주세요.",
};

const hits = new Map<string, number[]>();
function tooMany(ip: string) {
  const now = Date.now(), a = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  a.push(now); hits.set(ip, a);
  if (hits.size > 5000) hits.clear();
  return a.length > 30;
}

async function zoneOf(ip: string): Promise<"in" | "out"> {
  const { data } = await admin.from("dentweb_lookups").select("client_ip, created_at").eq("kind", "heartbeat").maybeSingle();
  const fresh = data && Date.now() - new Date(data.created_at).getTime() < 12 * 60_000;
  return fresh && ip && data.client_ip === ip ? "in" : "out";
}

async function ensureUser(employeeId: number, bound: string | null): Promise<string> {
  if (bound) return bound;
  // 주소에 무작위 값을 넣어 다른 사람이 미리 가입해 둘 수 없게 한다. 메일은 나가지 않는다.
  const { data, error } = await admin.auth.admin.createUser({
    email: `emp-${employeeId}-${crypto.randomUUID()}@staff.primes.co.kr`,
    password: crypto.randomUUID() + crypto.randomUUID().slice(0, 30),
    email_confirm: true, app_metadata: { employee_id: employeeId },
  });
  if (error) throw error;
  const id = data.user.id;
  const { data: rows, error: e2 } = await admin.from("employees").update({ user_id: id }).eq("id", employeeId).is("user_id", null).select("id");
  if (!e2 && rows?.length) return id;
  await admin.auth.admin.deleteUser(id);  // 동시에 두 번 로그인: 먼저 묶인 계정을 쓴다(방금 만든 빈 계정만 지움)
  const { data: cur } = await admin.from("employees").select("user_id").eq("id", employeeId).single();
  if (!cur?.user_id) throw e2 || new Error("계정 묶기 실패");
  return cur.user_id;
}

async function makeSession(userId: string, apikey: string) {
  const { data: u, error } = await admin.auth.admin.getUserById(userId);
  if (error || !u.user?.email) throw error || new Error("계정 없음");
  for (let i = 0; i < 2; i++) {
    const { data: link, error: e1 } = await admin.auth.admin.generateLink({ type: "magiclink", email: u.user.email });
    if (e1) throw e1;
    const { data: s } = await createClient(URL_, apikey, noSession).auth.verifyOtp({ token_hash: link.properties.hashed_token, type: "magiclink" });
    if (s?.session && s.session.user.id === userId) return { access_token: s.session.access_token, refresh_token: s.session.refresh_token };
  }
  throw new Error("세션 발급 실패");
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  const h = {
    "Access-Control-Allow-Origin": origin && ORIGINS.has(origin) ? origin : "https://sunqthecodemaker.github.io",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS", Vary: "Origin",
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
  };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: h });
  if (req.method === "OPTIONS") return new Response("ok", { headers: h });
  if (req.method !== "POST") return json({ error: "POST 만" }, 405);
  if (origin && !ORIGINS.has(origin)) return json({ error: "허용되지 않은 화면" }, 403);
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  if (tooMany(ip)) return json({ error: "잠시 뒤에 다시 해 주세요." }, 429);
  const apikey = req.headers.get("apikey") || "";
  const b = await req.json().catch(() => null);
  const name = typeof b?.name === "string" ? b.name.trim() : "", password = b?.password, next = b?.new_password;
  if (!name || name.length > 40 || typeof password !== "string" || !password || password.length > 72 || (next != null && typeof next !== "string")) {
    return json({ error: "이름과 비밀번호를 입력해 주세요." }, 400);
  }
  try {
    const { data: r, error } = await admin.rpc("staff_login_check", { p_name: name, p_password: password, p_zone: await zoneOf(ip), p_new_password: next ?? null });
    if (error) throw error;
    if (!r.ok) return json({ error: MSG[r.reason] || MSG.bad, code: r.reason }, r.reason === "locked" ? 429 : 401);
    return json({ session: await makeSession(await ensureUser(r.employee_id, r.user_id), apikey) });
  } catch (e) {
    console.error("staff-login:", (e as Error).message);
    return json({ error: "로그인 서버에 문제가 있습니다. 잠시 뒤에 다시 해 주세요." }, 500);
  }
});
