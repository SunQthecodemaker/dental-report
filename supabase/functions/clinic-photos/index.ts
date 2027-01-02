// 환자가 받은 링크 화면에서 사진을 볼 수 있게, 그 리포트에 들어 있는 사진만 기한 있는 주소로 바꿔 준다. 2027-01-02
// 입력 {app:"dental"|"pscare", id} → 환자용 DB 함수가 돌려주는 내용에 나오는 사진만. 만료된 링크는 빈 목록.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
const SECRET = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}")?.default as string;
if (!SECRET?.startsWith("sb_secret_")) throw new Error("SUPABASE_SECRET_KEYS.default 없음");
const admin = createClient(Deno.env.get("SUPABASE_URL")!, SECRET, { auth: { persistSession: false } });
const H = {
  "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: H });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  const b = await req.json().catch(() => null);
  if (req.method !== "POST" || !UUID.test(b?.id || "") || !["dental", "pscare"].includes(b?.app)) return json({ error: "잘못된 요청" }, 400);
  try {
    const dental = b.app === "dental", bucket = dental ? "dental-reports" : "pscare-photos";
    const { data, error } = dental ? await admin.rpc("get_patient_report", { p_id: b.id }) : await admin.rpc("pscare_report", { p_visit: b.id });
    if (error) throw error;
    const expires = dental ? data?.expires_at : data?.visit?.expires_at;
    if (!data || data.expired || (!dental && data.status !== "ok") || !expires) return json({ urls: {} });
    const re = new RegExp(`/storage/v1/object/public/${bucket}/([A-Za-z0-9._/-]+)`, "g");
    const paths = [...new Set([...JSON.stringify(data).matchAll(re)].map((m) => m[1]))].filter((p) => !p.includes("..")).slice(0, 300);
    if (!paths.length) return json({ urls: {} });
    const left = Math.floor((new Date(expires).getTime() - Date.now()) / 1000);
    const { data: signed, error: e2 } = await admin.storage.from(bucket).createSignedUrls(paths, Math.max(60, Math.min(left, 24 * 3600)));
    if (e2) throw e2;
    return json({ urls: Object.fromEntries(signed.filter((s) => s.signedUrl && s.path).map((s) => [s.path, s.signedUrl])) });
  } catch (e) {
    console.error("clinic-photos:", (e as Error).message);
    return json({ error: "사진을 불러오지 못했습니다." }, 500);
  }
});
