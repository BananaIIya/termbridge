__tb_active='run-1'
__tb_emit "$__tb_active.start" 0
__tb_show "$(< '/tmp/tb state/it'\''s/1/run-1.command.sh')"
builtin printf '\033]133;TermBridge;%s;%s;start\007' "$__tb_nonce" "$__tb_active" > /dev/tty
. '/tmp/tb state/it'\''s/1/run-1.command.sh'
__tb_run_code=$?
__tb_finish "$__tb_run_code"
return "$__tb_run_code"
