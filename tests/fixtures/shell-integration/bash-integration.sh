__tb_root='/tmp/tb state/it'\''s/1'
__tb_nonce='5f0c6c1e-9d7a-4b8e-8f55-2c1d0e9b7a31'
__tb_active=''
__tb_prompt_seq=0
unset TERMBRIDGE_INTEGRATION
__tb_lock_history() {
  if [[ -n $ZSH_VERSION ]]; then
    setopt HIST_IGNORE_SPACE
  fi
  case ${HISTCONTROL-} in
    *ignorespace*|*ignoreboth*) ;;
    '') HISTCONTROL=ignorespace ;;
    *) HISTCONTROL=ignorespace:$HISTCONTROL ;;
  esac
  if [[ -n ${TERMBRIDGE_HISTFILE-} ]]; then
    HISTFILE="$TERMBRIDGE_HISTFILE"
  fi
}
__tb_show() {
  [[ -n $1 ]] || return 0
  builtin printf '\033]133;TermBridge;%s;echo\007\033[2m$ %s\033[0m\n\033]133;TermBridge;%s;echo-end\007' "$__tb_nonce" "$1" "$__tb_nonce"
}
__tb_emit() {
  builtin printf '%s\n%s\n%s\n' "$2" "$PWD" "$__tb_nonce" > "$__tb_root/$1"
}
__tb_finish() {
  if [[ -n "$__tb_active" ]]; then
    builtin printf '\033]133;TermBridge;%s;%s\007' "$__tb_nonce" "$__tb_active" > /dev/tty
    __tb_emit "$__tb_active.done" "$1"
    __tb_active=''
  fi
}
__tb_prompt() {
  local __tb_prompt_code=$?
  __tb_lock_history
  __tb_finish "$__tb_prompt_code"
  builtin printf '\033]133;TermBridge;prompt\007' > /dev/tty
  __tb_prompt_seq=$((__tb_prompt_seq + 1))
  __tb_emit ready "$__tb_prompt_seq"
  return "$__tb_prompt_code"
}
__tb_lock_history
if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
  if [[ ${PROMPT_COMMAND[0]-} != __tb_prompt ]]; then
    if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == 'declare -a '* ]]; then
      PROMPT_COMMAND=(__tb_prompt "${PROMPT_COMMAND[@]}")
    else
      PROMPT_COMMAND=(__tb_prompt "${PROMPT_COMMAND-}")
    fi
  fi
else
  case ${PROMPT_COMMAND-} in
    __tb_prompt|'__tb_prompt;'*) ;;
    '') PROMPT_COMMAND=__tb_prompt ;;
    *) PROMPT_COMMAND="__tb_prompt;$PROMPT_COMMAND" ;;
  esac
fi
if [[ -n ${TERMBRIDGE_INITIAL_COMMAND-} ]]; then
  __tb_cmd="$TERMBRIDGE_INITIAL_COMMAND"
  unset TERMBRIDGE_INITIAL_COMMAND
  __tb_show "$__tb_cmd"
  eval "$__tb_cmd"
  unset __tb_cmd
fi
