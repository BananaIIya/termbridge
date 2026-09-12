import path from "node:path";
import type { ShellKind } from "../terminal-core/index.js";
import { quotePosixArg } from "../platform/index.js";

const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;
export const shellQuote = (value: string, shell: ShellKind) => shell === "bash" || shell === "zsh" ? quotePosixArg(value) : psQuote(value);
export const sourceScript = (file: string, shell: ShellKind) => ` . ${shellQuote(file, shell)}`;

/** Markers use a separate private directory, never terminal output. A random
 * trailer lets the reader reject partial files without confusing PTY text with
 * command completion. Prompt hooks also finish a run interrupted by Ctrl+C. */
export function integrationScript(directory: string, nonce: string, shell: ShellKind): string {
  if (shell === "bash" || shell === "zsh") {
    const prompt = shell === "zsh"
      ? `typeset -ga precmd_functions\nprecmd_functions=(__tb_prompt "\${precmd_functions[@]}")`
      : `if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == 'declare -a '* ]]; then
  PROMPT_COMMAND=(__tb_prompt "\${PROMPT_COMMAND[@]}")
else
  PROMPT_COMMAND=(__tb_prompt "\${PROMPT_COMMAND-}")
fi`;
    return `__tb_root=${quotePosixArg(directory)}
__tb_nonce=${quotePosixArg(nonce)}
__tb_active=''
__tb_prompt_seq=0
__tb_emit() {
  builtin printf '%s\\n%s\\n%s\\n' "$2" "$PWD" "$__tb_nonce" > "$__tb_root/$1"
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
  return ${shell === "zsh" ? "0" : '"$__tb_prompt_code"'}
}
${prompt}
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
