__tb_root='/tmp/tb state/it'\''s/1'
__tb_nonce='5f0c6c1e-9d7a-4b8e-8f55-2c1d0e9b7a31'
__tb_active=''
__tb_prompt_seq=0
__tb_emit() {
  builtin printf '%s\n%s\n%s\n' "$2" "$PWD" "$__tb_nonce" > "$__tb_root/$1"
}
__tb_finish() {
  if [[ -n "$__tb_active" ]]; then
    __tb_emit "$__tb_active.done" "$1"
    __tb_active=''
  fi
}
__tb_prompt() {
  local __tb_prompt_code=$?
  __tb_finish "$__tb_prompt_code"
  __tb_prompt_seq=$((__tb_prompt_seq + 1))
  __tb_emit ready "$__tb_prompt_seq"
  return "$__tb_prompt_code"
}
if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == 'declare -a '* ]]; then
  PROMPT_COMMAND=(__tb_prompt "${PROMPT_COMMAND[@]}")
else
  PROMPT_COMMAND=(__tb_prompt "${PROMPT_COMMAND-}")
fi
