import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { CACHE_KEY } from '../lib/photoUrls'

// 직원 화면 관문. 환자·보호자 화면(/report, /r)은 거치지 않는다.
// 직원 앱(연차)과 같은 이름·비밀번호로 로그인한다. 원장은 직원 앱처럼 이메일로. 로그인은 이 PC 가 기억한다.
const APP_NAME = '프라임에스 모바일 진단서'
const LOGIN_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/staff-login`
const STAFF_APP = 'https://sunqthecodemaker.github.io/off-schedule-manager/'

async function signIn(name, password, newPassword) {
  if (name.includes('@')) {
    const { error } = await supabase.auth.signInWithPassword({ email: name.toLowerCase(), password })
    return error ? { error: '이메일 또는 비밀번호가 맞지 않습니다.' } : {}
  }
  const res = await fetch(LOGIN_URL, {
    method: 'POST',
    headers: { apikey: import.meta.env.VITE_SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password, new_password: newPassword || undefined }),
  })
  const body = await res.json().catch(() => ({}))
  if (!body.session) return { error: body.error || '로그인하지 못했습니다. 잠시 뒤에 다시 해 주세요.', code: body.code }
  const { error } = await supabase.auth.setSession(body.session)
  return error ? { error: '로그인하지 못했습니다. 다시 해 주세요.' } : {}
}

export default function StaffGate({ children }) {
  const [state, setState] = useState('loading') // loading | out | denied | ok
  const [name, setName] = useState('')
  const [pw, setPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [needNew, setNeedNew] = useState(false)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const seq = useRef(0) // 늦게 온 이전 확인 결과는 버린다

  useEffect(() => {
    let alive = true
    const check = async (session) => {
      const my = ++seq.current
      if (!session) { if (alive) setState('out'); return }
      const { data, error } = await supabase.rpc('is_dental_staff')
      if (!alive || my !== seq.current) return
      // 확인 요청이 잠깐 실패하면 쓰던 화면은 그대로 둔다 — 실제 권한은 DB 규칙이 막는다
      if (error) { setState(prev => (prev === 'ok' ? 'ok' : 'out')); setMsg('로그인 확인에 실패했습니다. 다시 시도해 주세요.'); return }
      setState(data ? 'ok' : 'denied')
    }
    supabase.auth.getSession().then(({ data }) => check(data.session))
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      // 이 안에서 바로 supabase 를 부르면 잠금이 걸릴 수 있어 한 박자 뒤에 확인한다
      if (['SIGNED_IN', 'SIGNED_OUT', 'TOKEN_REFRESHED'].includes(event)) setTimeout(() => check(session), 0)
    })
    return () => { alive = false; sub.subscription.unsubscribe() }
  }, [])

  const login = async (e) => {
    e.preventDefault()
    if (!name.trim() || !pw || busy) return
    setBusy(true); setMsg('')
    try {
      const r = await signIn(name.trim(), pw, needNew ? newPw : '')
      if (r.code === 'need_new_password') { setNeedNew(true); setMsg('처음 비밀번호(또는 메일로 받은 임시 비밀번호)입니다. 앞으로 쓸 새 비밀번호를 정해 주세요. 직원 앱 비밀번호도 같이 바뀝니다.') }
      else if (r.error) setMsg(r.error)
      else { setPw(''); setNewPw(''); setNeedNew(false) }
    } catch { setMsg('인터넷 연결을 확인하고 다시 해 주세요.') }
    finally { setBusy(false) }
  }
  const logout = () => { localStorage.removeItem(CACHE_KEY); return supabase.auth.signOut({ scope: 'local' }) } // 이 PC 만

  if (state === 'loading') return <div style={s.wrap}><div style={s.note}>불러오는 중…</div></div>
  if (state === 'ok') return (
    <>
      {children}
      <button onClick={logout} style={s.logout} title="이 PC 에서 로그아웃">로그아웃</button>
    </>
  )
  if (state === 'denied') return (
    <div style={s.wrap}><div style={s.box}>
      <div style={s.title}>이 계정으로는 환자 자료를 볼 수 없습니다</div>
      <button onClick={logout} style={s.btn}>다른 계정으로 로그인</button>
    </div></div>
  )
  return (
    <div style={s.wrap}>
      <form onSubmit={login} style={s.box}>
        <div style={s.title}>{APP_NAME}</div>
        <div style={s.note}>직원 앱(연차)과 같은 이름·비밀번호로 로그인하세요.</div>
        <input value={name} onChange={e => { setName(e.target.value); setNeedNew(false) }} placeholder="이름" autoComplete="username" style={s.input} autoFocus />
        <input value={pw} onChange={e => setPw(e.target.value)} placeholder="비밀번호" type="password" autoComplete="current-password" style={s.input} />
        {needNew && <input value={newPw} onChange={e => setNewPw(e.target.value)} placeholder="새 비밀번호 (6자 이상)" type="password" autoComplete="new-password" style={s.input} autoFocus />}
        {msg && <div style={s.err}>{msg}</div>}
        <button type="submit" disabled={busy} style={s.btn}>{busy ? '확인 중…' : needNew ? '새 비밀번호로 로그인' : '로그인'}</button>
        <div style={s.note}>이 PC 에서 한 번 로그인하면 계속 기억합니다. <a href={STAFF_APP} style={{ color: '#6b6b66' }}>비밀번호를 잊었을 때</a></div>
      </form>
    </div>
  )
}

const s = {
  wrap: { minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f5f3ef' },
  box: { width: 320, padding: 28, background: '#fff', borderRadius: 12, boxShadow: '0 4px 24px rgba(0,0,0,0.08)', display: 'flex', flexDirection: 'column', gap: 12 },
  title: { fontSize: 18, fontWeight: 700, color: '#1a1a18' },
  input: { padding: '10px 12px', fontSize: 15, border: '1px solid #d6d3cc', borderRadius: 8 },
  btn: { padding: '11px 12px', fontSize: 15, background: '#1a1a18', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer' },
  err: { color: '#b91c1c', fontSize: 13, lineHeight: 1.5 },
  note: { color: '#6b6b66', fontSize: 12, lineHeight: 1.5 },
  logout: { position: 'fixed', right: 10, bottom: 10, padding: '5px 10px', fontSize: 11, background: 'rgba(55,65,81,0.75)', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', zIndex: 9999 },
}
