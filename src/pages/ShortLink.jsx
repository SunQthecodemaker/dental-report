import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { resolveShortCode } from '../lib/shortCode'
import { ReportLoading, ReportNotice, REPORT_NOT_FOUND } from './ReportView'

// 짧은 링크: r.primes.co.kr/<코드> → (Cloudflare 302) → /dental-report/r/<코드>
// 코드로 진단서 id 를 찾아 /report/<id> 로 바꿔 보낸다. 만료·표시는 ReportView 가 그대로 처리.
export default function ShortLink() {
  const { code } = useParams()
  const navigate = useNavigate()
  const [notFound, setNotFound] = useState(false)

  useEffect(() => {
    let alive = true
    resolveShortCode(code)
      .then(id => {
        if (!alive) return
        if (id) navigate(`/report/${id}`, { replace: true })
        else setNotFound(true)
      })
      .catch(() => { if (alive) setNotFound(true) })
    return () => { alive = false }
  }, [code, navigate])

  if (notFound) return <ReportNotice message={REPORT_NOT_FOUND} />
  return <ReportLoading />
}
