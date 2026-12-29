'use client'

import { Suspense, useEffect, useState, type FormEvent } from 'react'
import { createClient } from '@/lib/supabase'
import { useRouter, useSearchParams } from 'next/navigation'

type Mode = 'login' | 'signup' | 'reset'

const SAVED_EMAIL_KEY = 'lumiveil_saved_email'
const SAVE_LOGIN_KEY = 'lumiveil_save_login'

// ブラウザ／iCloudキーチェーン等のパスワードマネージャーに保存を依頼する（対応ブラウザのみ）
async function offerPasswordSave(email: string, password: string) {
  try {
    const w = window as unknown as {
      PasswordCredential?: new (data: { id: string; password: string; name?: string }) => Credential
    }
    if (typeof w.PasswordCredential === 'function' && navigator.credentials?.store) {
      await navigator.credentials.store(new w.PasswordCredential({ id: email, password, name: email }))
    }
  } catch {
    // 非対応・拒否されてもログイン処理には影響させない
  }
}

const linkStyle = {
  background: 'none',
  border: 'none',
  color: '#c9a84c',
  cursor: 'pointer',
  fontSize: '13px',
  textDecoration: 'none',
  fontFamily: 'inherit',
}

export default function AuthForm({ initialMode }: { initialMode: 'login' | 'signup' }) {
  return (
    <Suspense fallback={null}>
      <AuthFormInner initialMode={initialMode} />
    </Suspense>
  )
}

function AuthFormInner({ initialMode }: { initialMode: 'login' | 'signup' }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [mode, setMode] = useState<Mode>(initialMode)
  const [message, setMessage] = useState('')
  const [isError, setIsError] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saveLogin, setSaveLogin] = useState(false)
  const router = useRouter()
  const searchParams = useSearchParams()
  const supabase = createClient()

  useEffect(() => {
    const incoming = searchParams.get('message')
    if (incoming) {
      setIsError(true)
      setMessage(incoming)
    }
  }, [searchParams])

  // 保存済みのメールアドレスを復元（パスワードはアプリ側では保存しない）
  useEffect(() => {
    if (initialMode !== 'login') return
    try {
      const saved = localStorage.getItem(SAVED_EMAIL_KEY)
      const flag = localStorage.getItem(SAVE_LOGIN_KEY)
      if (saved) {
        setEmail(current => current || saved)
        setSaveLogin(true)
      } else if (flag === '1') {
        setSaveLogin(true)
      }
    } catch {
      // localStorage が使えない環境では何もしない
    }
  }, [initialMode])

  const handleSaveLoginChange = (checked: boolean) => {
    setSaveLogin(checked)
    try {
      localStorage.setItem(SAVE_LOGIN_KEY, checked ? '1' : '0')
      if (!checked) localStorage.removeItem(SAVED_EMAIL_KEY)
    } catch {
      // ignore
    }
  }

  const handleSubmit = async (form?: HTMLFormElement | null) => {
    // パスワードマネージャーの自動入力は onChange を発火しないことがあるため、フォームの値を優先する
    let loginEmail = email
    let loginPassword = password
    if (form) {
      const fd = new FormData(form)
      const fe = fd.get('email')
      const fp = fd.get('password')
      if (typeof fe === 'string' && fe) loginEmail = fe
      if (typeof fp === 'string' && fp) loginPassword = fp
      if (loginEmail !== email) setEmail(loginEmail)
      if (loginPassword !== password) setPassword(loginPassword)
    }

    setLoading(true)
    setMessage('')
    setIsError(false)

    if (mode === 'signup') {
      const { error } = await supabase.auth.signUp({ email: loginEmail, password: loginPassword })
      if (error) { setIsError(true); setMessage(error.message) }
      else setMessage('確認メールを送信しました。メールをご確認ください。')
    } else if (mode === 'reset') {
      const { error } = await supabase.auth.resetPasswordForEmail(loginEmail, {
        redirectTo: `${window.location.origin}/reset-password`,
      })
      if (error) { setIsError(true); setMessage(error.message) }
      else setMessage('パスワードリセット用のメールを送信しました。メールをご確認ください。')
    } else {
      const { data, error } = await supabase.auth.signInWithPassword({ email: loginEmail, password: loginPassword })
      if (error) { setIsError(true); setMessage(error.message) }
      else {
        const token = data.session?.access_token
        if (token) {
          try {
            await fetch('/api/session/touch', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
          } catch {
            // 端末登録に失敗してもログイン自体はブロックしない
          }
        }
        try {
          if (saveLogin) {
            localStorage.setItem(SAVED_EMAIL_KEY, loginEmail)
            localStorage.setItem(SAVE_LOGIN_KEY, '1')
          } else {
            localStorage.removeItem(SAVED_EMAIL_KEY)
            localStorage.setItem(SAVE_LOGIN_KEY, '0')
          }
        } catch {
          // ignore
        }
        if (saveLogin) await offerPasswordSave(loginEmail, loginPassword)
        router.push('/')
      }
    }
    setLoading(false)
  }

  const title = mode === 'signup' ? 'アカウント作成' : mode === 'reset' ? 'パスワード再発行' : 'ログイン'

  return (
    <div style={{
      minHeight: '100dvh',
      background: '#0a0e1a',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: '20px',
      fontFamily: 'var(--font-lumiveil-sans)',
    }}>
      <div style={{
        background: '#111827',
        border: '1px solid #1e293b',
        borderRadius: '12px',
        padding: '48px',
        width: '100%',
        maxWidth: '400px',
      }}>
        <div style={{ textAlign: 'center', marginBottom: '32px' }}>
          <div style={{ color: '#c9a84c', fontSize: '24px', fontWeight: 500, letterSpacing: '0.08em', marginBottom: '8px' }}>
            ✦ LUMIVEIL
          </div>
          <div style={{ color: '#64748b', fontSize: '14px' }}>{title}</div>
        </div>

        <form
          onSubmit={(e: FormEvent<HTMLFormElement>) => { e.preventDefault(); void handleSubmit(e.currentTarget) }}
          method="post"
        >
        <div style={{ marginBottom: '16px' }}>
          <input
            type="email"
            name="email"
            id="email"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="メールアドレス"
            value={email}
            onChange={e => setEmail(e.target.value)}
            style={{
              width: '100%',
              padding: '12px 16px',
              background: '#1e293b',
              border: '1px solid #334155',
              borderRadius: '8px',
              color: '#fff',
              fontSize: '14px',
              boxSizing: 'border-box',
            }}
          />
        </div>

        {mode !== 'reset' && (
          <div style={{ marginBottom: '24px', position: 'relative' }}>
            <input
              type={showPassword ? 'text' : 'password'}
              name="password"
              id="password"
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              placeholder="パスワード"
              value={password}
              onChange={e => setPassword(e.target.value)}
              style={{
                width: '100%',
                padding: '12px 76px 12px 16px',
                background: '#1e293b',
                border: '1px solid #334155',
                borderRadius: '8px',
                color: '#fff',
                fontSize: '14px',
                boxSizing: 'border-box',
              }}
            />
            <button
              type="button"
              onClick={() => setShowPassword(current => !current)}
              aria-label={showPassword ? 'パスワードを隠す' : 'パスワードを表示'}
              style={{
                position: 'absolute',
                right: '8px',
                top: '50%',
                transform: 'translateY(-50%)',
                padding: '6px 9px',
                borderRadius: '7px',
                border: '1px solid #334155',
                background: showPassword ? '#c9a84c' : 'rgba(255,255,255,0.04)',
                color: showPassword ? '#0a0e1a' : '#cbd5e1',
                fontSize: '12px',
                fontWeight: 500,
                cursor: 'pointer',
                fontFamily: 'inherit',
              }}
            >
              {showPassword ? '隠す' : '表示'}
            </button>
          </div>
        )}

        {mode === 'login' && (
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              marginTop: '-12px',
              marginBottom: '20px',
              color: '#cbd5e1',
              fontSize: '13px',
              cursor: 'pointer',
              userSelect: 'none',
            }}
          >
            <input
              type="checkbox"
              checked={saveLogin}
              onChange={e => handleSaveLoginChange(e.target.checked)}
              style={{ width: '16px', height: '16px', accentColor: '#c9a84c', cursor: 'pointer', margin: 0 }}
            />
            メールアドレスとパスワードを保存
          </label>
        )}

        {message && (
          <div style={{ color: isError ? '#f87171' : '#6ee7a0', fontSize: '13px', marginBottom: '16px', textAlign: 'center' }}>
            {message}
          </div>
        )}

        <button
          type="submit"
          disabled={loading}
          style={{
            width: '100%',
            padding: '12px',
            background: '#c9a84c',
            border: 'none',
            borderRadius: '8px',
            color: '#0a0e1a',
            fontSize: '15px',
            fontWeight: 500,
            cursor: loading ? 'not-allowed' : 'pointer',
            opacity: loading ? 0.7 : 1,
          }}
        >
          {loading ? '処理中...' : mode === 'signup' ? 'アカウント作成' : mode === 'reset' ? 'リセットメール送信' : 'ログイン'}
        </button>
        </form>

        <div style={{ textAlign: 'center', marginTop: '16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {mode === 'login' && (
            <>
              <button
                onClick={() => { setMode('reset'); setMessage('') }}
                style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: '12px' }}
              >
                パスワードを忘れた方はこちら
              </button>
              <a href="/signup" style={linkStyle}>
                新規登録はこちら
              </a>
            </>
          )}
          {mode === 'signup' && (
            <a href="/login" style={linkStyle}>
              すでにアカウントをお持ちの方はログイン
            </a>
          )}
          {mode === 'reset' && (
            <button
              onClick={() => { setMode('login'); setMessage('') }}
              style={{ background: 'none', border: 'none', color: '#c9a84c', cursor: 'pointer', fontSize: '13px' }}
            >
              ログインに戻る
            </button>
          )}
        </div>
      </div>

      <a
        href="/admin-login"
        style={{
          display: 'inline-block',
          padding: '10px 20px',
          background: 'rgba(255,255,255,0.06)',
          border: '1px solid #334155',
          borderRadius: '8px',
          color: '#94a3b8',
          fontSize: '13px',
          fontWeight: 500,
          textDecoration: 'none',
          letterSpacing: '0.04em',
        }}
      >
        管理者用ログイン
      </a>
    </div>
  )
}
