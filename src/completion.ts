import { ALLOWED, SHELLS, VALUES, type Shell } from './cli-options.ts';

const words = Object.keys(ALLOWED).sort().join(' ');
const shells = SHELLS.join(' ');
const options = Object.entries(ALLOWED).map(([name, flags]) => [name, [...flags.map(f => '--' + f), '--help']] as const);
const valueFlags = [...VALUES].map(flag => '--' + flag);
const paths = ['--vault', '--from', '--to'];
const formats = 'json text';
const transcript = formats + ' srt vtt';

function fish() {
  const index = '(count (commandline -opc))';
  const command = '(commandline -opc)[2]';
  return [
    `complete -c myab -n 'test ${index} -eq 1' -f -a '${words}'`,
    ...[['help', words], ['completion', shells]].map(([name, choices]) =>
      `complete -c myab -n 'test ${index} -eq 2; and test ${command} = ${name}' -f -a '${choices}'`),
    `complete -c myab -n 'test ${index} -gt 2; and contains -- ${command} help completion' -f`,
    ...options.flatMap(([name, flags]) => flags.map(flag => {
      const values = name === 'transcript' ? transcript : formats;
      const args = flag === '--format' ? `-x -a '${values}'` : paths.includes(flag) ? '-r -F' :
        VALUES.has(flag.slice(2)) ? '-x' : '-f';
      const position = ['help', 'completion'].includes(name) ? 'eq' : 'ge';
      return `complete -c myab -n 'test ${index} -${position} 2; and test ${command} = ${name}' -l ${flag.slice(2)} ${args}`;
    }))
  ].join('\n');
}

function powershell() {
  return `Register-ArgumentCompleter -Native -CommandName myab,myab.cmd,myab.ps1 -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    $tokens = @($commandAst.CommandElements | Where-Object { $_.Extent.StartOffset -lt $cursorPosition })
    $commands = '${words}'
    $options = @{
${options.map(([name, flags]) => `        '${name}' = '${flags.join(' ')}'`).join('\n')}
    }
    $index = $tokens.Count
    if ($wordToComplete) { $index-- }
    $command = if ($tokens.Count -gt 1) { $tokens[1].Extent.Text }
    $prev = $tokens[$index - 1].Extent.Text
    $choices = if ($index -le 1) { $commands }
        elseif ($command -eq 'help') { if ($index -eq 2) { $commands } }
        elseif ($command -eq 'completion') { if ($index -eq 2) { '${shells}' } }
        elseif ($prev -eq '--format' -and ($options[$command] -split ' ') -contains '--format') {
            if ($command -eq 'transcript') { '${transcript}' } else { '${formats}' }
        } elseif (('${valueFlags.join(' ')}' -split ' ') -notcontains $prev) { $options[$command] }
    # Leave paths to PowerShell's native filename completer.
    $choices -split ' ' | Where-Object { $_ -and $_.StartsWith($wordToComplete, [StringComparison]::OrdinalIgnoreCase) }
}`;
}

export function completion(shell: Shell) {
  if (shell === 'fish') return fish();
  if (shell === 'powershell') return powershell();
  const bash = shell === 'bash';
  const setup = bash ? 'local commandName="${COMP_WORDS[1]}" prev="${COMP_WORDS[COMP_CWORD-1]}" index=$COMP_CWORD'
    : 'local commandName="$words[2]" prev="$words[CURRENT-1]" index=$((CURRENT-1))';
  const directories = bash ? `local directory
        COMPREPLY=()
        compopt -o filenames 2>/dev/null || :
        while IFS= read -r directory; do COMPREPLY+=("$directory"); done < <(compgen -d -- "\${COMP_WORDS[COMP_CWORD]}")`
    : '_files -/';
  const finish = bash ? 'COMPREPLY=( $(compgen -W "$choices" -- "${COMP_WORDS[COMP_CWORD]}" || :) )'
    : '[[ -n $choices ]] && compadd -- ${=choices}';
  const pathPairs = options.flatMap(([name, flags]) => flags.filter(flag => paths.includes(flag)).map(flag => name + ':' + flag));
  return `_myab() {
  ${setup}
  local choices=''
  if (( index == 1 )); then
    choices='${words}'
  elif [[ $commandName == help ]]; then
    if (( index == 2 )); then choices='${words}'; fi
  elif [[ $commandName == completion ]]; then
    if (( index == 2 )); then choices='${shells}'; fi
  else
    case "$commandName" in
${options.map(([name, flags]) => `      ${name}) choices='${flags.join(' ')}' ;;`).join('\n')}
    esac
    case "$commandName:$prev" in
      ${pathPairs.join('|')})
        ${directories}
        return ;;
      transcript:--format) choices='${transcript}' ;;
      *:--format)
        if [[ " $choices " == *" --format "* ]]; then choices='${formats}'; else choices=''; fi ;;
      ${valueFlags.filter(flag => flag !== '--format').map(flag => '*:' + flag).join('|')}) choices='' ;;
    esac
  fi
  ${finish}
}
${bash ? 'complete -F _myab myab' : 'compdef _myab myab'}`;
}
