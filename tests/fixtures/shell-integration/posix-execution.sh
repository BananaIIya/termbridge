__tb_active='run-1'
__tb_emit "$__tb_active.start" 0
. '/tmp/tb state/it'\''s/1/run-1.command.sh'
__tb_run_code=$?
__tb_finish "$__tb_run_code"
return "$__tb_run_code"
