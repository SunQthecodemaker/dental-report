import { createClient } from '@supabase/supabase-js'
import { makePhotoFetch } from './photoUrls'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

// storageKey: 같은 주소(github.io)의 직원 앱과 로그인을 섞지 않는다. PS케어와는 같은 이름이라 한 번 로그인으로 둘 다 된다.
export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: { storageKey: 'primes-clinic-staff' },
  global: { fetch: makePhotoFetch(supabaseUrl, () => supabase) },
})
