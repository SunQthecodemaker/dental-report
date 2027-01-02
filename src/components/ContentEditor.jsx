import { useEffect, useRef, useState } from 'react'
import { signPaths } from '../lib/photoUrls'
import { supabase } from '../lib/supabase'
import { generateImageCaption } from '../lib/gemini'
import { parseMarkingsAttr } from '../lib/markings'
import { compressImage, IMAGE_CACHE_CONTROL } from '../lib/imageCompress'

/**
 * ContentEditor — AI 작성 단계: 하나의 워드 문서형 편집기
 * 좌측: AI 초안 (읽기전용, 참조)
 * 우측: contentEditable 편집 영역 (이미지 붙여넣기 지원 → Supabase Storage 업로드)
 *
 * 데이터: { body: HTML, personalNote, appealPoints }
 */
// AI Vision 캡션 접두어로 사진 타입 판정
function detectPhotoType(caption) {
  if (!caption) return ''
  const c = caption.trim()
  if (/^파노라마/.test(c)) return 'panorama'
  if (/^측모두부|^측모 두부|^세팔로|^cephalo/i.test(c)) return 'cephalogram'
  if (/^구내/.test(c)) return 'intraoral'
  if (/^전치부|^근접/.test(c)) return 'intraoral'
  if (/^얼굴/.test(c)) return 'face'
  return 'other'
}

export default function ContentEditor({ original, edited, onChange, onUploadingChange, commitRef, markPatchRef, onOpenMarker }) {
  const editorRef = useRef(null)
  const inputTimerRef = useRef(null)
  const [uploading, setUploading] = useState(false)
  const [pendingCaptions, setPendingCaptions] = useState(0) // 사진은 들어갔고 AI 캡션만 기다리는 수
  const [noteDraft, setNoteDraft] = useState(edited?.personalNote || '')
  const bodyInitialized = useRef(false)

  // 편집 영역에서 사진 위에 올렸을 때만 마킹 버튼을 띄운다
  const [markBtn, setMarkBtn] = useState(null)   // { top, left, src, markings }
  const handleEditorHover = (e) => {
    const img = e.target
    if (!img || img.tagName !== 'IMG' || !editorRef.current) { return }
    const box = editorRef.current.getBoundingClientRect()
    const r = img.getBoundingClientRect()
    setMarkBtn({
      // 래퍼 기준 좌표 (편집 영역이 스크롤돼도 사진을 따라간다)
      top: r.top - box.top + editorRef.current.scrollTop + 8,
      left: r.right - box.left - 78,
      src: img.getAttribute('src') || '',
      markings: parseMarkingsAttr(img.getAttribute('data-markings')),
    })
  }

  // 업로드 상태를 상위(Editor)에 전파 → 단계 전환 잠금에 사용
  // 캡션 대기 중에도 잠근다 — 단계를 넘기면 늦게 온 캡션을 넣을 편집기가 사라진다
  useEffect(() => {
    onUploadingChange?.(uploading || pendingCaptions > 0)
  }, [uploading, pendingCaptions, onUploadingChange])

  // 외부에서 commit 강제 호출 가능하도록 ref 노출 (디자인하기 버튼 flush용)
  useEffect(() => {
    if (commitRef) {
      commitRef.current = () => {
        if (inputTimerRef.current) { clearTimeout(inputTimerRef.current); inputTimerRef.current = null }
        if (!editorRef.current) return null
        const html = editorRef.current.innerHTML
        onChange({ ...edited, body: html })
        return html
      }
    }
    return () => { if (commitRef) commitRef.current = null }
  }, [commitRef, edited, onChange])

  /**
   * 마킹 결과를 편집기 DOM 에 직접 반영한다.
   * 본문은 아래에서 "최초 1회만" innerHTML 로 넣기 때문에, 밖에서 edited.body 만 바꾸면
   * 편집기 DOM 은 옛 상태로 남는다. 그 상태로 다음 commit 이 돌면 마킹이 통째로 덮여 사라진다.
   */
  useEffect(() => {
    if (!markPatchRef) return undefined
    markPatchRef.current = (src, serialized) => {
      if (!editorRef.current || !src) return
      editorRef.current.querySelectorAll(`img[src="${src}"]`).forEach(img => {
        if (serialized) img.setAttribute('data-markings', serialized)
        else img.removeAttribute('data-markings')
      })
    }
    return () => { markPatchRef.current = null }
  }, [markPatchRef])

  // 최초 1회만 innerHTML 설정 + 레거시 데이터 자동 복구 (unnest + 종횡비로 타입 판정)
  useEffect(() => {
    if (!editorRef.current || bodyInitialized.current) return
    editorRef.current.innerHTML = edited?.body || ''

    // 1) 중첩된 figure 자동 unnest
    const nested = editorRef.current.querySelectorAll('figure figure')
    let didModify = false
    nested.forEach(nestedFig => {
      let cur = nestedFig.parentElement
      while (cur && cur.tagName !== 'FIGURE') cur = cur.parentElement
      if (cur && cur.parentElement) {
        cur.parentElement.insertBefore(nestedFig, cur.nextSibling)
        didModify = true
      }
    })

    // 2) data-phototype 없는 figure는 이미지 종횡비로 자동 판정
    const unclassified = Array.from(editorRef.current.querySelectorAll('figure:not([data-phototype])'))
    const classifyRatio = (ratio) => {
      if (ratio > 1.8) return { type: 'panorama', orient: 'wide' }
      if (ratio < 0.9) return { type: 'cephalogram', orient: 'portrait' }
      if (ratio > 1.2) return { type: 'intraoral', orient: 'landscape' }
      return { type: 'intraoral', orient: 'square' }
    }
    // img.decode()로 확실히 로드 대기 (load 이벤트 race 방지)
    const imgJobs = unclassified.map(async fig => {
      const img = fig.querySelector('img')
      if (!img) return false
      try {
        if (img.decode) await img.decode()
      } catch { /* decode 실패 무시 */ }
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) return false
      const r = img.naturalWidth / img.naturalHeight
      const { type, orient } = classifyRatio(r)
      fig.setAttribute('data-phototype', type)
      img.setAttribute('data-phototype', type)
      if (!img.getAttribute('data-orient')) img.setAttribute('data-orient', orient)
      if (!fig.getAttribute('data-orient')) fig.setAttribute('data-orient', orient)
      return true
    })

    const flush = () => {
      if (!editorRef.current) return
      onChange({ ...edited, body: editorRef.current.innerHTML })
    }

    Promise.all(imgJobs).then(results => {
      if (results.some(Boolean) || didModify) flush()
    }).catch(() => { if (didModify) flush() })

    bodyInitialized.current = true
  }, [edited, onChange])

  useEffect(() => {
    setNoteDraft(edited?.personalNote || '')
  }, [edited?.personalNote])

  // 캡션은 사진을 넣고 몇 초 뒤에 도착한다 — 그 사이 바뀐 personalNote 등을 옛 값으로 덮지 않게 최신 값을 쓴다
  const editedRef = useRef(edited)
  useEffect(() => { editedRef.current = edited }, [edited])

  const commitBody = () => {
    if (!editorRef.current) return
    const html = editorRef.current.innerHTML
    onChange({ ...editedRef.current, body: html })
  }

  const handleInput = () => {
    if (inputTimerRef.current) clearTimeout(inputTimerRef.current)
    inputTimerRef.current = setTimeout(commitBody, 300)
  }

  const revertToDraft = () => {
    if (!editorRef.current) return
    if (!confirm('편집 내용을 AI 초안으로 되돌립니다. 계속하시겠어요?')) return
    editorRef.current.innerHTML = original?.body || ''
    commitBody()
  }

  // 이미지 업로드: Supabase Storage "dental-reports/content/" 경로
  const uploadImage = async (original) => {
    const file = await compressImage(original)
    const ext = (file.type.split('/')[1] || 'png').toLowerCase().replace('jpeg', 'jpg')
    const name = `content/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`
    const { error } = await supabase.storage.from('dental-reports').upload(name, file, {
      contentType: file.type, cacheControl: IMAGE_CACHE_CONTROL, upsert: false,
    })
    if (error) throw error
    // 보관함이 비공개라 화면에는 서명 주소를 쓴다(저장할 때 기본 주소로 바뀐다 — lib/photoUrls.js)
    const url = (await signPaths(supabase, [name]))[name]
    if (!url) throw new Error('사진 주소를 만들지 못했습니다')
    return url
  }

  // 이미지 종횡비로 orient 결정 (portrait / landscape / wide)
  // 올린 파일로 바로 판정 — 업로드된 사진을 다시 내려받지 않는다 (속도 + 전송량)
  const detectOrient = (file) => new Promise((resolve) => {
    const src = URL.createObjectURL(file)
    const probe = new Image()
    const done = (orient) => { URL.revokeObjectURL(src); resolve(orient) }
    probe.onload = () => {
      const r = probe.naturalWidth / probe.naturalHeight
      if (r > 2) done('wide')
      else if (r > 1.2) done('landscape')
      else if (r < 0.85) done('portrait')
      else done('square')
    }
    probe.onerror = () => done('landscape')
    probe.src = src
  })

  // figure + img + figcaption 묶음 삽입. 캡션은 비워 두고 AI 캡션이 오면 applyCaption 이 채운다
  const insertImageAtCaret = (url, orient) => {
    const fig = document.createElement('figure')
    fig.setAttribute('data-orient', orient)

    const img = document.createElement('img')
    img.src = url
    img.setAttribute('data-orient', orient)
    fig.appendChild(img)

    const cap = document.createElement('figcaption')
    cap.setAttribute('data-placeholder', '사진 종류 확인 중...')
    fig.appendChild(cap)

    const sel = window.getSelection()
    const root = editorRef.current
    let range = null
    if (sel && sel.rangeCount > 0 && root?.contains(sel.anchorNode)) {
      range = sel.getRangeAt(0)
      const anchor = sel.anchorNode
      const anchorEl = anchor?.nodeType === 1 ? anchor : anchor?.parentElement

      /**
       * figure 는 반드시 편집 영역의 최상위 형제로 들어가야 한다.
       * 커서가 있던 자리에 그냥 꽂으면 제목 안(<h2>사진</h2>)이나 figure 안으로 들어가는데,
       * 미리보기는 <h2> 를 제목으로만 읽고 안을 뒤지지 않아 사진이 통째로 사라진다.
       * (편집 화면은 DOM 을 그대로 그리므로 멀쩡해 보여 알아채기 어렵다.)
       * 그래서 커서가 담긴 최상위 블록을 찾아 그 "뒤"에 넣는다.
       */
      let block = anchorEl
      while (block && block !== root && block.parentElement !== root) block = block.parentElement
      if (block && block !== root && block.parentElement === root) {
        range = document.createRange()
        range.setStartAfter(block)
        range.setEndAfter(block)
      } else {
        range.deleteContents()
      }
      range.insertNode(fig)
      // 커서를 figure 바로 뒤로 이동 (다음 paste 안전 + 텍스트 이어쓰기 가능)
      range.setStartAfter(fig)
      range.setEndAfter(fig)
      sel.removeAllRanges()
      sel.addRange(range)
    } else {
      editorRef.current.appendChild(fig)
    }
    commitBody()
  }

  // 늦게 도착한 AI 캡션(사진 종류)을 해당 사진에 채운다
  const applyCaption = (url, caption) => {
    const img = editorRef.current?.querySelector(`img[src="${url}"]`)
    const fig = img?.closest('figure')
    const cap = fig?.querySelector('figcaption')
    if (!cap) return                       // 그새 사진을 지웠다
    cap.setAttribute('data-placeholder', '사진 설명 입력...')
    if (caption && !cap.textContent.trim()) { // 그새 직원이 직접 적었으면 그대로 둔다
      cap.textContent = caption
      const phototype = detectPhotoType(caption)
      if (phototype) {
        fig.setAttribute('data-phototype', phototype)
        img.setAttribute('data-phototype', phototype)
      }
    }
    commitBody()
  }

  /**
   * 사진 여러 장을 한꺼번에 처리 — 업로드·캡션을 전부 동시에 시작하고,
   * 사진은 업로드되는 대로(약 1초) 고른 순서대로 넣는다. 캡션은 몇 초 뒤 따로 채워진다.
   * (예전엔 캡션이 나올 때까지 사진을 안 넣고, 여러 장이면 한 장씩 차례로 기다렸다)
   */
  const addImages = async (files) => {
    if (files.length === 0) return
    setUploading(true)
    setPendingCaptions(n => n + files.length)
    const jobs = files.map(file => {
      const url = uploadImage(file)
      url.catch(() => {}) // 실패는 아래 순서대로 꺼낼 때 알린다 (먼저 실패해도 "처리 안 된 에러"로 안 뜨게)
      return {
        orient: detectOrient(file),
        url,
        caption: generateImageCaption(file).finally(() => setPendingCaptions(n => n - 1)),
      }
    })
    try {
      for (const job of jobs) {
        let url
        try { url = await job.url }
        catch (err) { alert('이미지 업로드 실패: ' + err.message); continue }
        insertImageAtCaret(url, await job.orient)
        job.caption.then(caption => applyCaption(url, caption))
      }
    } finally {
      setUploading(false)
    }
  }

  const handlePaste = async (e) => {
    const items = e.clipboardData?.items || []
    const imageItems = Array.from(items).filter(it => it.type?.startsWith('image/'))

    if (imageItems.length > 0) {
      e.preventDefault()
      await addImages(imageItems.map(item => item.getAsFile()).filter(Boolean))
      return
    }

    // 텍스트 붙여넣기는 서식 제거 (plain text)
    const text = e.clipboardData?.getData('text/plain')
    if (text) {
      e.preventDefault()
      document.execCommand('insertText', false, text)
    }
  }

  // drag&drop 이미지도 지원
  const handleDrop = async (e) => {
    const files = Array.from(e.dataTransfer?.files || []).filter(f => f.type.startsWith('image/'))
    if (files.length === 0) return
    e.preventDefault()
    await addImages(files)
  }


  // 헤딩 삽입 단축 버튼
  const insertHeading = (text) => {
    if (!editorRef.current) return
    editorRef.current.focus()
    document.execCommand('insertHTML', false, `<h2>${text}</h2><p></p>`)
    commitBody()
  }

  return (
    <div style={S.container}>
      {/* ── 좌측: AI 초안 (읽기전용) ── */}
      <div style={S.left}>
        <div style={S.panelHead}>
          <span style={S.badge}>AI 초안</span>
          <span style={S.hint}>참조용 (수정 불가)</span>
        </div>
        <div className="ro-draft" style={S.roBody} dangerouslySetInnerHTML={{ __html: original?.body || '<p style="color:#9ca3af">초안이 비어있습니다.</p>' }} />
      </div>

      {/* ── 우측: 편집 ── */}
      <div style={S.right}>
        <div style={S.panelHead}>
          <span style={{ ...S.badge, background: '#7c3aed', color: '#fff' }}>내용 편집</span>
          <span style={S.hint}>워드 문서처럼 자유 편집 · 사진 붙여넣기 가능</span>
          <div style={{ flex: 1 }} />
          <button onClick={revertToDraft} style={S.revertBtn} title="AI 초안으로 되돌리기">↺ 초안</button>
        </div>

        {/* 툴바 */}
        <div style={S.toolbar}>
          <span style={S.toolLabel}>소제목 추가:</span>
          <button style={S.toolBtn} onClick={() => insertHeading('구외 소견')}>구외 소견</button>
          <button style={S.toolBtn} onClick={() => insertHeading('구내 소견')}>구내 소견</button>
          <button style={S.toolBtn} onClick={() => insertHeading('치료 계획')}>치료 계획</button>
          <button style={S.toolBtn} onClick={() => insertHeading('종합 안내')}>종합 안내</button>
          {uploading ? <span style={S.uploading}>📤 업로드 중...</span>
            : pendingCaptions > 0 && <span style={S.uploading}>🏷 사진 종류 확인 중...</span>}
        </div>

        {/* 편집 영역 — 사진 위에 마킹 버튼을 겹쳐 띄우기 위해 relative 래퍼로 감싼다.
            버튼을 contentEditable 안에 넣으면 편집·저장 때 같이 섞여 들어가므로 바깥에 둔다. */}
        <div style={{ position: 'relative' }} onMouseLeave={() => setMarkBtn(null)}>
          <div
            ref={editorRef}
            contentEditable
            suppressContentEditableWarning
            onInput={handleInput}
            onBlur={commitBody}
            onPaste={handlePaste}
            onDrop={handleDrop}
            onDragOver={(e) => e.preventDefault()}
            onMouseOver={handleEditorHover}
            style={S.editor}
            data-placeholder="여기에 내용을 작성하거나 사진을 붙여넣으세요..."
          />
          {markBtn && onOpenMarker && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}   /* 편집 포커스 유지 */
              onClick={() => onOpenMarker(markBtn.src, markBtn.markings)}
              style={{ ...S.markBtn, top: markBtn.top, left: markBtn.left }}
              title="이 사진에 마킹"
            >
              {markBtn.markings.length > 0 ? `📍 ${markBtn.markings.length}` : '📍 마킹'}
            </button>
          )}
        </div>

        {/* 맞춤 안내 (personalNote) */}
        <div style={{ marginTop: '20px' }}>
          <div style={S.subSecTitle}>맞춤 안내 <span style={S.subSecHint}>(환자에게 드리는 개인화 메시지)</span></div>
          <textarea
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            onBlur={() => onChange({ ...edited, personalNote: noteDraft })}
            style={S.noteTa}
            rows={4}
            placeholder="환자 성향을 반영한 맞춤 메시지..."
          />
        </div>
      </div>
    </div>
  )
}

const S = {
  container: { display: 'flex', gap: 0, minHeight: '520px', border: '1px solid #e5e7eb', borderRadius: '12px', overflow: 'hidden', background: '#fff' },

  left: { flex: '0 0 36%', overflow: 'auto', padding: '20px', background: '#f8f9fa', borderRight: '1px solid #e5e7eb', maxHeight: 'calc(100vh - 200px)' },
  right: { flex: 1, overflow: 'auto', padding: '20px', display: 'flex', flexDirection: 'column' },

  panelHead: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '14px', paddingBottom: '12px', borderBottom: '1px solid #e5e7eb' },
  badge: { padding: '4px 12px', borderRadius: '20px', fontSize: '13px', fontWeight: '600', background: '#e5e7eb', color: '#374151' },
  hint: { fontSize: '12px', color: '#9ca3af' },

  // 읽기전용 본문 스타일
  roBody: {
    fontSize: '13px', lineHeight: '1.9', color: '#4b5563',
  },

  // 편집기
  toolbar: {
    display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 10px',
    background: '#f5f2ed', border: '1px solid #e5e0d5', borderRadius: '8px 8px 0 0',
    borderBottom: 'none', flexWrap: 'wrap',
  },
  toolLabel: { fontSize: '11px', color: '#6b7280', marginRight: '4px' },
  toolBtn: {
    padding: '4px 10px', background: '#fff', color: '#b5976a',
    border: '1px solid #d4c8b4', borderRadius: '6px',
    fontSize: '12px', fontWeight: 600, cursor: 'pointer',
  },
  uploading: { marginLeft: 'auto', fontSize: '12px', color: '#b5976a', fontWeight: 600 },

  // 사진 위에 겹쳐 뜨는 마킹 버튼 (편집 영역 바깥에 그린다)
  markBtn: {
    position: 'absolute', zIndex: 5,
    padding: '4px 10px',
    background: 'rgba(26,26,24,0.88)', color: '#d4c8b4',
    border: '1px solid rgba(181,151,106,0.5)', borderRadius: '6px',
    fontSize: '11px', fontWeight: 600, cursor: 'pointer',
    fontFamily: "'Pretendard', sans-serif",
  },
  editor: {
    minHeight: '360px',
    padding: '20px 24px',
    border: '1px solid #d4c8b4',
    borderRadius: '0 0 8px 8px',
    fontSize: '15px',
    lineHeight: '1.9',
    color: '#1f2937',
    background: '#fff',
    outline: 'none',
    fontFamily: "'Pretendard', 'Noto Sans KR', sans-serif",
    overflow: 'auto',
  },

  subSecTitle: { fontSize: '13px', fontWeight: 700, color: '#1a1a18', marginBottom: '6px' },
  subSecHint: { fontSize: '11px', color: '#9ca3af', fontWeight: 400, marginLeft: '4px' },
  noteTa: {
    width: '100%', padding: '10px 12px', border: '1px solid #d1d5db', borderRadius: '8px',
    fontSize: '14px', lineHeight: '1.7', resize: 'vertical', fontFamily: 'inherit',
    color: '#1f2937', boxSizing: 'border-box', outline: 'none',
  },

  revertBtn: { padding: '4px 10px', background: '#fef3c7', color: '#92400e', border: '1px solid #fde68a', borderRadius: '6px', fontSize: '11px', cursor: 'pointer', fontWeight: 600 },
}
