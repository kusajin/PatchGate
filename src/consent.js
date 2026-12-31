'use strict';
/**
 * consent —— 首次使用同意门（"弹框 + 记时间 + 不同意不让用"）
 *
 * 设计要点（CLI 场景必须区分交互 / 非交互，否则会卡死 CI）：
 *  · 交互终端（TTY 且非 --json/--quiet 且非 CI）：打印条款，要求输入大写 AGREE 才继续；
 *    其它输入或 Ctrl-C = 拒绝 → exit 28，绝不放行。
 *  · 非交互（CI / 管道 / --json / --quiet / 无 TTY）：不能真弹窗（会挂死），改为要求
 *    ——已存在有效同意记录，或——显式 --accept-terms / GALAMOTH_ACCEPT_TERMS=1（视为调用方已获授权）。
 *    两者皆无 → exit 28 CONSENT_REQUIRED。
 *
 * 记录两处（对齐"写操作只落 .galamoth/、须进 git"的既有规矩）：
 *  · 用户级 ~/.galamoth/consent.json —— "这个人同意过"（跨仓库通用，绝不进任何仓库 git）
 *    字段：termsVersion / galamothVersion / major / who / host / timeISO / epoch / tz / acceptedVia
 *  · 仓库级 <repo>/.galamoth/first-use.json —— "本仓库首次被扫的时间"（应 commit）
 *
 * 重新同意触发：termsVersion 变化 或 galamoth 主版本号变化 → 旧记录失效，需重新 AGREE。
 *
 * 退出码 28 = CONSENT_REQUIRED，加入全序最前（碰任何仓库文件之前）：
 *   28 > 3 > 24 > 23 > 26 > 22 > 21 > 27 > 20 > 1 > 25 > 10 > 0
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

const TERMS_VERSION = '1.1';
function galamothVersion() {
  try { return require('../package.json').version; } catch (e) { return '0.1.3'; }
}

const TERMS = [
  '╔══════════════════════════════════════════════════════════════════╗',
  '║  galamoth 首次使用 · 请阅读并同意以下条款后再继续使用            ║',
  '╚══════════════════════════════════════════════════════════════════╝',
  'galamoth 是一个【只读】仓库分诊器：它只告诉你哪里有真风险、该谁去处理、',
  '现在能不能动手；它【不修改】你的任何代码，也【不上传】任何内容到外部。',
  '',
  '使用本工具，即表示你理解并接受：',
  '  1. 它会读取你指定仓库里的文件（受 G0 闸约束：脏树/可疑钩子/规则被改会直接拒绝）。',
  '  2. 默认报告【不含源码行】；密钥只以不可逆指纹（sha256 前 8 位）出现，',
  '     绝不回写明文。只有显式 --with-evidence 才附带代码行，密钥仍是指纹。',
  '  3. v0.1 不调用 Trivy/Semgrep/Gitleaks，密钥与代码维度是"降级模式"',
  '     （内置正则，召回约 60%），依赖 CVE 来自内置快照表。',
  '     ⇒ 结论最多是 PARTIAL（部分完成），【永远不会写"零风险/零发现"】。',
  '  4. 它会把"你已同意"这件事记到 ~/.galamoth/consent.json（含时间、账号、',
  '     主机、版本），并在本仓库根目录 .galamoth/first-use.json 记下首次扫描时间（G0 通过后）。',
  '  5. 工具可能有漏报与误报；最终判断与安全责任始终在人，不在工具。',
  '',
  '条款版本 v' + TERMS_VERSION + ' · 程序版本 ' + galamothVersion() + ' · 不同意则无法使用（exit 28）。'
].join('\n');

function userConsentPath() { return path.join(os.homedir(), '.galamoth', 'consent.json'); }

function readUserConsent() {
  try { return JSON.parse(fs.readFileSync(userConsentPath(), 'utf8')); } catch (e) { return null; }
}

// 旧同意是否仍有效：条款版本一致 且 主版本号一致
function consentValid(c) {
  if (!c || !c.termsVersion) return false;
  if (String(c.termsVersion) !== String(TERMS_VERSION)) return false;
  const major = String(galamothVersion()).split('.')[0];
  if (String(c.major == null ? (c.galamothVersion || '').split('.')[0] : c.major) !== major) return false;
  return true;
}

function writeConsent(via) {
  const dir = path.join(os.homedir(), '.galamoth');
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date();
  let who = 'unknown';
  try { who = process.env.USER || process.env.USERNAME || os.userInfo().username || 'unknown'; } catch (e) {}
  let tz = 'local';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || process.env.TZ || 'local'; } catch (e) {}
  const rec = {
    termsVersion: TERMS_VERSION,
    galamothVersion: galamothVersion(),
    major: String(galamothVersion()).split('.')[0],
    who, host: os.hostname(),
    timeISO: now.toISOString(), epoch: now.getTime(), tz,
    acceptedVia: via, pid: process.pid
  };
  fs.writeFileSync(userConsentPath(), JSON.stringify(rec, null, 2) + '\n');
  return rec;
}

// 解析 git 根：repoRoot 可能是子目录，首用记录必须落在仓库根 .galamoth/（否则 G0 会把它当成脏文件）
function gitTop(repoRoot) {
  try {
    return execSync('git rev-parse --show-toplevel', { cwd: repoRoot, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch (e) { return null; }
}

function firstUseExists(repoRoot) {
  const top = gitTop(repoRoot);
  return !!(top && fs.existsSync(path.join(top, '.galamoth', 'first-use.json')));
}

// 仓库级首次使用时间（幂等：已存在则不覆盖；由 CLI 在 G0 通过后调用，避免自造 exit 26）
function recordRepoFirstUse(repoRoot, rec) {
  try {
    const top = gitTop(repoRoot);
    if (!top) return;
    const d = path.join(top, '.galamoth'); fs.mkdirSync(d, { recursive: true });
    const p = path.join(d, 'first-use.json');
    if (fs.existsSync(p)) return;
    fs.writeFileSync(p, JSON.stringify({
      firstScanISO: rec.timeISO, epoch: rec.epoch, by: rec.who, host: rec.host,
      galamothVersion: rec.galamothVersion, termsVersion: rec.termsVersion
    }, null, 2) + '\n');
  } catch (e) {}
}

/**
 * ensureConsent(argv, repoRoot, cb)
 *  cb({ok:true, rec, already}) 或 cb({ok:false, code:28, reason})
 */
function ensureConsent(argv, repoRoot, cb) {
  argv = argv || [];
  const hasFlag = argv.indexOf('--accept-terms') >= 0 || process.env.GALAMOTH_ACCEPT_TERMS === '1';
  const existing = readUserConsent();
  if (consentValid(existing)) return cb({ ok: true, rec: existing, already: true });

  const interactive = !!(process.stdin && process.stdin.isTTY) && !!(process.stdout && process.stdout.isTTY)
    && argv.indexOf('--json') < 0 && argv.indexOf('--quiet') < 0 && !process.env.CI;

  if (!interactive) {
    if (hasFlag) {
      const rec = writeConsent(existing ? 'flag --accept-terms (re-consent)' : 'flag --accept-terms');
      return cb({ ok: true, rec, already: false });
    }
    return cb({
      ok: false, code: 28,
      reason: existing
        ? ('已有同意记录但已失效（条款 ' + existing.termsVersion + '→' + TERMS_VERSION + ' 或主版本变化），需重新同意')
        : '尚无同意记录'
    });
  }

  // 交互"弹框"
  const readline = require('readline');
  process.stdout.write('\n' + TERMS + '\n');
  process.stdout.write('─'.repeat(60) + '\n');
  process.stdout.write('输入大写 AGREE 并回车 = 已阅读并同意；其它任何输入 / Ctrl-C = 拒绝（exit 28）。\n');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let done = false;
  const finish = (code, rec) => { if (done) return; done = true; try { rl.close(); } catch (e) {} if (code === 0) cb({ ok: true, rec, already: false }); else process.exit(code); };
  rl.on('SIGINT', () => { process.stdout.write('\n已取消（未同意）。\n'); finish(130); });
  rl.question('请键入 AGREE 以继续 > ', (ans) => {
    if (String(ans).trim() === 'AGREE') {
      const rec = writeConsent('interactive');
      process.stdout.write('✓ 已记录你的同意：' + rec.timeISO + ' · ' + rec.who + '@' + rec.host + ' · 条款 v' + rec.termsVersion + '\n');
      process.stdout.write('  用户级记录：~/.galamoth/consent.json\n  本仓库记录：.galamoth/first-use.json（请 commit）\n\n');
      finish(0, rec);
    } else {
      process.stdout.write('✗ 未键入 AGREE，视为拒绝。galamoth 退出（exit 28）。\n');
      finish(28);
    }
  });
}

module.exports = { ensureConsent, TERMS, TERMS_VERSION, galamothVersion, consentValid, readUserConsent, writeConsent, recordRepoFirstUse, firstUseExists };
