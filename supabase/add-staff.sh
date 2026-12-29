#!/bin/bash
# 모바일진단서 직원 계정 만들기 + 허락 표(dental_staff)에 넣기. 본진에서 실행.
#   bash supabase/add-staff.sh <아이디 또는 메일> "<이름표>"            → 새 계정. 비밀번호는 물어볼 때 입력(화면·파일·명령 인자에 안 남음)
#   bash supabase/add-staff.sh --existing <메일> "<이름표>"             → 이미 있는 계정을 허락(가입이 열려 있어 본인 확인 후에만)
#   bash supabase/add-staff.sh --remove <아이디 또는 메일>              → 허락 표에서 빼기(즉시 못 들어옴, 계정은 남김)
# 열쇠는 본진 보관소 supabase-offapp-secret-default 에서 실행 때만 읽고, curl 에는 파일로 넘긴다.
set -euo pipefail
U=https://chnqtrmlglqdmzqwsazm.supabase.co
DOMAIN="${STAFF_EMAIL_DOMAIN:-staff.primes.co.kr}"   # 화면 src/components/StaffGate.jsx 와 같은 값
T=$(mktemp -d); chmod 700 "$T"; trap 'rm -rf "$T"' EXIT
printf 'apikey: %s\nContent-Type: application/json\n' "$(~/clau/secret-get.sh supabase-offapp-secret-default pw)" > "$T/h"
C=(curl -sS --fail-with-body -H @"$T/h")
mode=add
case "${1:-}" in --remove) mode=remove; shift;; --existing) mode=existing; shift;; esac
id="${1:?아이디}"; label="${2:-$id}"
email=$(printf '%s' "$id" | tr 'A-Z' 'a-z' | tr -d ' '); [[ "$email" == *@* ]] || email="$email@$DOMAIN"

find_uid(){ # 모든 쪽 훑기
  local page=1 out
  while :; do
    out=$("${C[@]}" "$U/auth/v1/admin/users?page=$page&per_page=200")
    r=$(printf '%s' "$out" | python3 -c 'import sys,json;e=sys.argv[1];us=json.load(sys.stdin).get("users",[]);m=[u["id"] for u in us if (u.get("email") or "").lower()==e];print(m[0] if m else ("" if us else "END"))' "$email")
    [ "$r" = END ] && { echo ""; return; }
    [ -n "$r" ] && { echo "$r"; return; }
    page=$((page+1))
  done
}
uid=$(find_uid)

if [ $mode = remove ]; then
  [ -n "$uid" ] || { echo "계정 없음: $email"; exit 1; }
  n=$("${C[@]}" -H "Prefer: return=representation" -X DELETE "$U/rest/v1/dental_staff?user_id=eq.$uid" | python3 -c 'import sys,json;print(len(json.load(sys.stdin)))')
  echo "허락 빼기: $n 행"; exit 0
fi
if [ $mode = add ]; then
  [ -z "$uid" ] || { echo "이미 있는 계정: $email — 본인 계정이 맞는지 확인한 뒤 --existing 으로"; exit 1; }
  IFS= read -rsp "비밀번호(8자 이상): " pw; echo; IFS= read -rsp "한 번 더: " pw2; echo
  [ "$pw" = "$pw2" ] && [ ${#pw} -ge 8 ] || { echo "비밀번호가 다르거나 짧음"; exit 1; }
  uid=$(printf '%s\n%s' "$email" "$pw" | python3 -c 'import sys,json;e,p=sys.stdin.read().split("\n",1);print(json.dumps({"email":e,"password":p,"email_confirm":True}))' \
    | "${C[@]}" -X POST --data-binary @- "$U/auth/v1/admin/users" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
  unset pw pw2
  echo "계정 만듦: $email"
fi
[ -n "$uid" ] || { echo "계정 없음: $email"; exit 1; }
n=$(python3 -c 'import json,sys;print(json.dumps({"user_id":sys.argv[1],"label":sys.argv[2]}))' "$uid" "$label" \
  | "${C[@]}" -H "Prefer: resolution=merge-duplicates,return=representation" -X POST --data-binary @- "$U/rest/v1/dental_staff" | python3 -c 'import sys,json;print(len(json.load(sys.stdin)))')
echo "허락 표 넣기: $n 행 ($email)"
