import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'

// 직원 화면(목록·편집·설정) 관문. 환자 화면(/report, /r)은 이걸 거치지 않는다.
// 로그인은 브라우저가 기억한다(자동 연장). 허락된 계정(dental_staff 표)이어야 통과.
// 아이디에 @ 가 없으면 STAFF_EMAIL_DOMAIN 을 붙여 Supabase 로그인 메일 주소로 쓴다.
const STAFF_EMAIL_DOMAIN = import.meta.env.VITE_STAFF_EMAIL_DOMAIN || 'staff.primes.co.kr'

const toEmail = (id) => (id.includes('@') ? id : `${id}@${STAFF_EMAIL_DOMAIN}`).trim().toLowerCase()

export default function StaffGate({ children }) {
  const [state, setState] = useState('loading') // loading | out | denied | ok
  const [id, setId] = useState('')
  const [pw, setPw] = useState('')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const seq = useRef(0) // 늦게 온 이전 확인 결과는 버린다(로그아웃 직후 ok 로 되돌아가는 것 방지)

  useEffect(() => {
    let alive = true
    const check = async (session) => {
      const my = ++seq.current
      if (!session) { if (alive) setState('out'); return }
      const { data, error } = await supabase.rpc('is_dental_staff')
      if (!alive || my !== seq.current) return
      // 확인 요청 자체가 실패(잠깐 끊김 등)하면 쓰던 화면은 그대로 둔다 — 실제 권한은 DB 규칙이 막는다
      if (error) { setState(prev => (prev === 'ok' ? 'ok' : 'out')); if (!session) setMsg(''); else setMsg('로그인 확인에 실패했습니다. 다시 시도해 주세요.'); return }
      setState(data ? 'ok' : 'denied')
    }
    supabase.auth.getSession().then(({ data }) => check(data.session))
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'TOKEN_REFRESHED') check(session)
    })
    return () => { alive = false; sub.subscription.unsubscribe() }
  }, [])

  const login = async (e) => {
    e.preventDefault()
    if (!id.trim() || !pw) return
    setBusy(true); setMsg('')
    const { error } = await supabase.auth.signInWithPassword({ email: toEmail(id), password: pw })
    setBusy(false)
    if (error) setMsg('아이디 또는 비밀번호가 맞지 않습니다.')
    else setPw('')
  }
  const logout = () => supabase.auth.signOut({ scope: 'local' }) // 이 PC 만

  if (state === 'loading') return <div style={s.wrap}><div style={s.note}>불러오는 중…</div></div>
  if (state === 'ok') return (
    <>
      {children}
      <button onClick={logout} style={s.logout} title="이 PC 에서 로그아웃">로그아웃</button>
    </>
  )
  if (state === 'denied') return (
    <div style={s.wrap}><div style={s.box}>
      <div style={s.title}>이 계정은 모바일 진단서를 쓸 수 없습니다</div>
      <button onClick={logout} style={s.btn}>다른 계정으로 로그인</button>
    </div></div>
  )
  return (
    <div style={s.wrap}>
      <form onSubmit={login} style={s.box}>
        <div style={s.title}>🦷 프라임에스 모바일 진단서</div>
        <input value={id} onChange={e => setId(e.target.value)} placeholder="아이디" autoComplete="username" style={s.input} autoFocus />
        <input value={pw} onChange={e => setPw(e.target.value)} placeholder="비밀번호" type="password" autoComplete="current-password" style={s.input} />
        {msg && <div style={s.err}>{msg}</div>}
        <button type="submit" disabled={busy} style={s.btn}>{busy ? '확인 중…' : '로그인'}</button>
        <div style={s.note}>이 PC 에서 한 번 로그인하면 계속 기억합니다.</div>
      </form>
    </div>
  )
}

const s = {
  wrap: { minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f5f3ef' },
  box: { width: 320, padding: 28, background: '#fff', borderRadius: 12, boxShadow: '0 4px 24px rgba(0,0,0,0.08)', display: 'flex', flexDirection: 'column', gap: 12 },
  title: { fontSize: 18, fontWeight: 700, color: '#1a1a18', marginBottom: 4 },
  input: { padding: '10px 12px', fontSize: 15, border: '1px solid #d6d3cc', borderRadius: 8 },
  btn: { padding: '11px 12px', fontSize: 15, background: '#1a1a18', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer' },
  err: { color: '#b91c1c', fontSize: 13 },
  note: { color: '#6b6b66', fontSize: 12 },
  logout: { position: 'fixed', right: 10, bottom: 10, padding: '5px 10px', fontSize: 11, background: 'rgba(55,65,81,0.75)', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', zIndex: 9999 },
}
