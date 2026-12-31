// Starting an external tool with an ARGUMENT LIST, never a shell string (2.1.0, #288). The
// device tools pass values the project chose (the app identifier, the URL scheme, a journey's
// file name, an `--env` pair), and through 2.0.x they put each one between double quotes in a
// string for a shell. Double quotes stop neither `$(…)` nor backticks, so a value holding
// either ran as a command on the machine running the lane.
//
// Two shells were in the way, and each has its own answer:
//   the machine's: runTool starts the tool itself;
//   the DEVICE's: `adb shell` joins its arguments and hands the text to the shell on the
//     device, so a value in that text goes through deviceCommand.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'
import { MAX_BUFFER } from './gate.mjs'

// Windows starts an .exe by name and nothing else: Node refuses a .cmd or .bat without a
// shell (it answers EINVAL), and maestro installs as a .bat. So the file is found here, and a
// batch file goes through cmd.exe with every character cmd.exe acts on escaped.
const WINDOWS_EXTENSIONS = ['.exe', '.cmd', '.bat']

function findOnWindows(tool, env) {
  const dirs = isAbsolute(tool) ? [null] : (env.PATH ?? env.Path ?? '').split(';').filter(Boolean)
  for (const dir of dirs) {
    for (const extension of WINDOWS_EXTENSIONS) {
      const file = dir === null ? `${tool}${extension}` : join(dir, `${tool}${extension}`)
      if (existsSync(file)) return file
    }
  }
  return null
}

const CMD_META = /[()\][%!^"`<>&|;, *?]/g
const caret = (text) => text.replace(CMD_META, '^$&')

// Quoted the way a program's own argument parser undoes, then escaped twice for cmd.exe: once
// for the line it is given, once for the batch file, whose `%*` is read as a line again.
// SOURCE: https://learn.microsoft.com/en-us/cpp/c-language/parsing-c-command-line-arguments (backslashes before a quote are doubled)
function batchArgument(value) {
  const quoted = String(value)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1')
  return caret(caret(`"${quoted}"`))
}

/**
 * What to spawn for `tool` on this platform. A tool found nowhere keeps its bare name, so the
 * spawn itself reports it missing.
 * @param {string} tool a name on PATH, or an absolute path without its Windows extension
 * @param {readonly string[]} args
 * @param {{ platform?: string, env?: Record<string, string | undefined> }} [on]
 * @returns {{ file: string, args: string[], options: { windowsVerbatimArguments?: boolean } }}
 */
export function toolCommand(tool, args, { platform = process.platform, env = process.env } = {}) {
  const found = platform === 'win32' ? findOnWindows(tool, env) : null
  if (found === null || found.endsWith('.exe')) {
    return { file: found ?? tool, args: [...args], options: {} }
  }
  const line = [caret(found), ...args.map(batchArgument)].join(' ')
  return {
    file: env.comspec ?? env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true },
  }
}

/**
 * Run a tool to its end and return what spawnSync returns: a tool that is not installed comes
 * back as `error` with a null `status`, never as a throw.
 * @param {string} tool @param {readonly string[]} args
 * @param {{ timeout?: number, killSignal?: NodeJS.Signals, encoding?: BufferEncoding }} [opts]
 */
export function runTool(tool, args, opts = {}) {
  const command = toolCommand(tool, args)
  return spawnSync(command.file, command.args, {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    ...command.options,
    ...opts,
  })
}

/**
 * The one text argument of `adb shell`: fixed words as they are, then each value as one
 * single-quoted word, which a POSIX shell, the device's included, takes literally.
 * @param {readonly string[]} words @param {...string} values
 */
export function deviceCommand(words, ...values) {
  return [...words, ...values.map((value) => `'${value.replaceAll("'", "'\\''")}'`)].join(' ')
}
