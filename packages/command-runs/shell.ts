import path from "node:path";
import { quotePosixArg } from "../platform/index.js";

/** The shells a managed terminal can run; the worker (native/common/src/shell.rs) decides which. */
export type ShellKind = "pwsh" | "powershell" | "zsh" | "bash";

const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** File markers carry exit status and cwd; a nonce-bearing PTY fence orders
 * completion behind durable command output. Prompt hooks also finish a run
 * interrupted by Ctrl+C. */
export function integrationScript(directory: string, nonce: string, shell: ShellKind): string {
  if (shell === "bash" || shell === "zsh") {
    const prompt = shell === "zsh"
      ? `typeset -ga precmd_functions\nprecmd_functions=(__tb_prompt "\${precmd_functions[@]}")`
      : `if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
  if [[ \${PROMPT_COMMAND[0]-} != __tb_prompt ]]; then
    if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == 'declare -a '* ]]; then
      PROMPT_COMMAND=(__tb_prompt "\${PROMPT_COMMAND[@]}")
    else
      PROMPT_COMMAND=(__tb_prompt "\${PROMPT_COMMAND-}")
    fi
  fi
else
  case \${PROMPT_COMMAND-} in
    __tb_prompt|'__tb_prompt;'*) ;;
    '') PROMPT_COMMAND=__tb_prompt ;;
    *) PROMPT_COMMAND="__tb_prompt;$PROMPT_COMMAND" ;;
  esac
fi`;
    return `__tb_root=${quotePosixArg(directory)}
__tb_nonce=${quotePosixArg(nonce)}
__tb_active=''
__tb_prompt_seq=0
unset TERMBRIDGE_INTEGRATION
__tb_lock_history() {
  if [[ -n $ZSH_VERSION ]]; then
    setopt HIST_IGNORE_SPACE
  fi
  case \${HISTCONTROL-} in
    *ignorespace*|*ignoreboth*) ;;
    '') HISTCONTROL=ignorespace ;;
    *) HISTCONTROL=ignorespace:$HISTCONTROL ;;
  esac
  if [[ -n \${TERMBRIDGE_HISTFILE-} ]]; then
    HISTFILE="$TERMBRIDGE_HISTFILE"
  fi
}
__tb_show() {
  [[ -n $1 ]] || return 0
  builtin printf '\\033]133;TermBridge;%s;echo\\007\\033[2m$ %s\\033[0m\\n\\033]133;TermBridge;%s;echo-end\\007' "$__tb_nonce" "$1" "$__tb_nonce"
}
__tb_emit() {
  builtin printf '%s\\n%s\\n%s\\n' "$2" "$PWD" "$__tb_nonce" > "$__tb_root/$1"
}
__tb_finish() {
  if [[ -n "$__tb_active" ]]; then
    builtin printf '\\033]133;TermBridge;%s;%s\\007' "$__tb_nonce" "$__tb_active" > /dev/tty
    __tb_emit "$__tb_active.done" "$1"
    __tb_active=''
  fi
}
__tb_prompt() {
  local __tb_prompt_code=$?
  __tb_lock_history
  __tb_finish "$__tb_prompt_code"
  builtin printf '\\033]133;TermBridge;prompt\\007' > /dev/tty
  __tb_prompt_seq=$((__tb_prompt_seq + 1))
  __tb_emit ready "$__tb_prompt_seq"
  return ${shell === "zsh" ? "0" : '"$__tb_prompt_code"'}
}
__tb_lock_history
${prompt}
if [[ -n \${TERMBRIDGE_INITIAL_COMMAND-} ]]; then
  __tb_cmd="$TERMBRIDGE_INITIAL_COMMAND"
  unset TERMBRIDGE_INITIAL_COMMAND
  __tb_show "$__tb_cmd"
  eval "$__tb_cmd"
  unset __tb_cmd
fi
`;
  }
  return `$global:__tbRoot = ${psQuote(directory)}
$global:__tbNonce = ${psQuote(nonce)}
$global:__tbActive = ''
$global:__tbPromptSeq = 0
$global:__tbOriginalPrompt = $function:prompt
function global:__tbEmit($file, $code) {
  $text = [string]$code + "\n" + $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.Path + "\n" + $global:__tbNonce + "\n"
  [System.IO.File]::WriteAllText([System.IO.Path]::Combine($global:__tbRoot, $file), $text, [System.Text.UTF8Encoding]::new($false))
}
function global:__tbFinish($code) {
  if ($global:__tbActive) { __tbEmit ($global:__tbActive + '.done') $code; $global:__tbActive = '' }
}
function global:prompt {
  $tbOk = $?
  $tbExit = $global:LASTEXITCODE
  if ($global:__tbActive) { if ($tbExit) { __tbFinish $tbExit } elseif ($tbOk) { __tbFinish 0 } else { __tbFinish 1 } }
  $global:__tbPromptSeq++
  __tbEmit 'ready' $global:__tbPromptSeq
  if ($global:__tbOriginalPrompt) { & $global:__tbOriginalPrompt } else { 'PS ' + (Get-Location) + '> ' }
}
`.replaceAll('"\n"', '"`n"');
}

export function executionScript(directory: string, runId: string, shell: ShellKind): string {
  const commandFile = path.join(directory, `${runId}.command${shell === "bash" || shell === "zsh" ? ".sh" : ".ps1"}`);
  if (shell === "bash" || shell === "zsh") return `__tb_active=${quotePosixArg(runId)}
__tb_emit "$__tb_active.start" 0
__tb_show "$(< ${quotePosixArg(commandFile)})"
builtin printf '\\033]133;TermBridge;%s;%s;start\\007' "$__tb_nonce" "$__tb_active" > /dev/tty
. ${quotePosixArg(commandFile)}
__tb_run_code=$?
__tb_finish "$__tb_run_code"
return "$__tb_run_code"
`;
  return `$global:__tbActive = ${psQuote(runId)}
$global:LASTEXITCODE = 0
__tbEmit ($global:__tbActive + '.start') 0
$tbCode = 130
try {
  . ${psQuote(commandFile)}
  $tbOk = $?
  $tbCode = $global:LASTEXITCODE
  if (!$tbCode -and !$tbOk) { $tbCode = 1 }
} catch {
  $tbCode = 1
  Write-Error $_ -ErrorAction Continue
} finally {
  __tbFinish $tbCode
  $global:LASTEXITCODE = $tbCode
}
`;
}
