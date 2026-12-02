'use strict';
// QA 截图脚本（qa-settings / qa-render / qa-mobile）共用的参数解析和输出保护。
// 起因：Electron 的启动参数写在脚本路径前面时，旧的 qa-settings.js 把自己的路径当成了截图目标，
// 一次审查运行把 PNG 写到了 scripts/qa-settings.js 上，还在 scripts/ 里留下了别的截图。
// 规则：
//   - 只取脚本路径后面的参数；Electron / Chromium 的开关（--no-sandbox、--user-data-dir=… 等）不论写在哪边都忽略。
//   - 输出只能是 .png；先把父目录按 realpath（跟随符号链接）解析成真实位置，之后只往这个解析后的位置写。
//   - 不写进仓库的源码目录（src、scripts、test、native、cloud、assets、.git），不覆盖已有的非 PNG 文件、符号链接或目录。
//   - 一次运行要写的所有文件在开窗口之前全部核对一遍；没给输出位置时用一个新建的临时目录。
//   - 写文件先写同目录下的临时文件（O_EXCL，不跟随符号链接）再改名，替换的是目录项本身。
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PROTECTED_DIRS = ['src', 'scripts', 'test', 'native', 'cloud', 'assets', '.git'];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// macOS / Windows 的默认文件系统不分大小写：比较路径时统一转小写，SCRIPTS/x.png 也算在 scripts/ 里。
const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';

class QaUsageError extends Error {}

function sameFile(a, b) {
  try {
    const left = fs.statSync(a);
    const right = fs.statSync(b);
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

// 脚本路径之后的参数。按文件身份（dev + inode）找脚本自己，相对路径、符号链接、大小写不同都认得出来。
function scriptArgs(scriptFile, argv = process.argv) {
  const index = argv.findIndex((arg, i) => i > 0 && !arg.startsWith('-') && sameFile(path.resolve(arg), scriptFile));
  if (index < 0) throw new QaUsageError(`cannot find ${path.basename(scriptFile)} on the command line`);
  return { before: argv.slice(1, index), after: argv.slice(index + 1) };
}

// values：要带值的选项（--output X 或 --output=X）；flags：不带值的开关。其余以 - 开头的参数当成 Electron / Chromium 的开关忽略。
function parseArgs(scriptFile, { values = [], flags = [] } = {}, argv = process.argv) {
  const { before, after } = scriptArgs(scriptFile, argv);
  const own = [...values, ...flags];
  const misplaced = before.find((arg) => own.some((name) => arg === `--${name}` || arg.startsWith(`--${name}=`)));
  if (misplaced) throw new QaUsageError(`${misplaced} must come after the script path`);
  const options = {};
  const positional = [];
  const ignored = [];
  for (let i = 0; i < after.length; i += 1) {
    const arg = after[i];
    const match = /^--([^=]+)(?:=([\s\S]*))?$/.exec(arg);
    if (match && values.includes(match[1])) {
      let value = match[2];
      if (value === undefined) {
        value = after[i + 1];
        i += 1;
      }
      if (!value) throw new QaUsageError(`--${match[1]} needs a value`);
      if (Object.prototype.hasOwnProperty.call(options, match[1])) throw new QaUsageError(`--${match[1]} given twice`);
      options[match[1]] = value;
    } else if (match && flags.includes(match[1])) {
      if (match[2] !== undefined) throw new QaUsageError(`--${match[1]} takes no value`);
      options[match[1]] = true;
    } else if (arg.length > 1 && arg.startsWith('-')) {
      ignored.push(arg);
    } else {
      positional.push(arg);
    }
  }
  if (ignored.length) console.log(`ignoring Electron/Chromium switches: ${ignored.join(' ')}`);
  return { options, positional };
}

function comparable(file) {
  const normal = path.normalize(file).normalize('NFC');
  return CASE_INSENSITIVE ? normal.toLowerCase() : normal;
}

function isInside(child, parent) {
  const relative = path.relative(comparable(parent), comparable(child));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function realOrSelf(file) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return file;
  }
}

function protectedRoots() {
  const repo = realOrSelf(REPO_ROOT);
  return PROTECTED_DIRS.map((name) => realOrSelf(path.join(repo, name)));
}

// 把路径解析成真实位置：最深一级已存在的祖先按 realpath 展开（跟随符号链接），还不存在的部分原样接上。
function resolveReal(target) {
  const absolute = path.resolve(target);
  const missing = [];
  let existing = absolute;
  for (;;) {
    try {
      fs.lstatSync(existing);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new QaUsageError(`cannot inspect ${existing}: ${error.message}`);
      const parent = path.dirname(existing);
      if (parent === existing) break;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
  let real;
  try {
    real = fs.realpathSync.native(existing);
  } catch (error) {
    throw new QaUsageError(`cannot resolve ${existing} (dangling symlink?): ${error.message}`);
  }
  if (missing.length && !fs.statSync(real).isDirectory()) {
    throw new QaUsageError(`${existing} is not a directory`);
  }
  return path.join(real, ...missing);
}

function assertNotProtected(real, original) {
  const hit = protectedRoots().find((root) => isInside(real, root));
  if (hit) {
    throw new QaUsageError(`refusing to write ${original}: ${real} is inside the source directory ${path.relative(realOrSelf(REPO_ROOT), hit) || hit}`);
  }
}

function hasPngSignature(file) {
  const handle = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(PNG_SIGNATURE.length);
    const read = fs.readSync(handle, head, 0, head.length, 0);
    return read === head.length && head.equals(PNG_SIGNATURE);
  } finally {
    fs.closeSync(handle);
  }
}

// 截图文件：只能是 .png，不在源码目录里；已有的同名项必须是普通 PNG 文件（不是符号链接、目录或别的文件）。返回解析后的真实路径。
function resolveOutputFile(file) {
  if (typeof file !== 'string' || !file) throw new QaUsageError('missing output path');
  if (path.extname(file).toLowerCase() !== '.png') throw new QaUsageError(`output must end in .png: ${file}`);
  const parent = resolveReal(path.dirname(path.resolve(file)));
  const real = path.join(parent, path.basename(file));
  assertNotProtected(real, file);
  let stat = null;
  try {
    stat = fs.lstatSync(real);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new QaUsageError(`cannot inspect ${real}: ${error.message}`);
  }
  if (stat) {
    if (stat.isSymbolicLink()) throw new QaUsageError(`refusing to replace symlink ${real}`);
    if (!stat.isFile()) throw new QaUsageError(`refusing to replace non-file ${real}`);
    if (!hasPngSignature(real)) throw new QaUsageError(`refusing to overwrite existing non-PNG file ${real}`);
  }
  return real;
}

// 截图目录：不在源码目录里；已存在时必须是目录。返回解析后的真实路径。
function resolveOutputDir(dir) {
  if (typeof dir !== 'string' || !dir) throw new QaUsageError('missing output directory');
  const real = resolveReal(dir);
  assertNotProtected(real, dir);
  if (fs.existsSync(real) && !fs.statSync(real).isDirectory()) {
    throw new QaUsageError(`output directory is not a directory: ${real}`);
  }
  return real;
}

function freshOutputDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

// 一次运行要写的全部文件：名字 → 已核对的真实路径。
function planOutputs(dir, names) {
  const realDir = resolveOutputDir(dir);
  const plan = new Map();
  for (const name of names) {
    if (path.basename(name) !== name) throw new QaUsageError(`bad output name: ${name}`);
    plan.set(name, resolveOutputFile(path.join(realDir, name)));
  }
  return plan;
}

// image 是 Electron 的 NativeImage 或 PNG 的 Buffer。写之前再核一次目标（运行期间可能有人放了别的文件）。
function writePng(file, image) {
  const buffer = Buffer.isBuffer(image) ? image : image.toPNG();
  if (!buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) throw new Error(`not PNG data for ${file}`);
  const target = resolveOutputFile(file);
  if (target !== file) throw new Error(`output path changed while running: ${file} -> ${target}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const staged = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(staged, buffer, { flag: 'wx' });
  try {
    fs.renameSync(staged, target);
  } catch (error) {
    fs.rmSync(staged, { force: true });
    throw error;
  }
  return target;
}

// 参数或输出位置不对：打印原因和用法，退出码 2（在 app ready 之前调用，不会开任何窗口）。
function exitUsage(error, usage) {
  console.error(error instanceof QaUsageError ? error.message : error);
  if (usage) console.error(usage);
  process.exit(2);
}

module.exports = {
  PROTECTED_DIRS,
  QaUsageError,
  exitUsage,
  freshOutputDir,
  parseArgs,
  planOutputs,
  resolveOutputDir,
  resolveOutputFile,
  writePng
};
