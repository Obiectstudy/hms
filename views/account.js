// 账号页（本机多账号 + 云同步）：登记 / 切换 / 改名 / 删除 + 登录 / 注册 / 找回密码 / 同步。
// 隔离原则见 js/accounts.js：一个账号一个 IndexedDB 库，本机数据永远留在这台设备。
// 云端只做「整库快照的备份与恢复」：登录后把本机数据推上去，换设备时再拉下来；
// 冲突时先在本机留一份副本（meta.conflictBackup），绝不静默覆盖本机数据。
import { el, toast, confirmDialog, openSheet, emptyState, staggerEnter, armPageMotion, countUp } from '../js/ui.js';
import {
  listAccounts, getActiveAccount, createAccount, renameAccount, removeAccount,
  dbNameForAccount, LEGACY_DB_NAME, MAX_ACCOUNTS,
} from '../js/accounts.js';
import { currentAccount, switchAccount, getSyncState, setSyncState } from '../js/store.js';
import { dumpAll, loadAll, getMeta, setMeta, beginSync, syncLabelOf, getDbName } from '../js/db.js';
import {
  baseUrl as CLOUD_BASE_URL, isCloudConfigured, readCloudAuth, writeCloudAuth,
  clearCloudToken, bindAccountServerId, expireCloudSession,
} from '../js/cloud-config.js';
import { createCloudTransport } from '../js/cloud-transport.js';
// encodePayloadForUpload / createStreamCompressor / utf8Bytes / PUSH_BODY_LIMIT_BYTES 用于「上传体积」那一行
import {
  runSyncOnce, createSyncScheduler, readConflictBackup, syncDigestOf,
  encodePayloadForUpload, createStreamCompressor, utf8Bytes, PUSH_BODY_LIMIT_BYTES,
} from '../js/sync.js';
import { exportBackupJSON } from './settings.js';
import { clearWidgetSummary, cancelNativeReminders } from '../js/reminders.js';

const go = (hash) => window.HMS.navigate(hash);
const refresh = () => window.HMS.refresh();

const messageOf = (error) => (error && error.message ? error.message : String(error));

const isLegacy = (account) => dbNameForAccount(account) === LEGACY_DB_NAME;

// 同步层的存储接口：js/sync.js 保持「零 import 的纯函数层」，存储与网络都由调用方注入。
const SYNC_STORAGE = { beginSync, dumpAll, getSyncState, setSyncState, loadAll, getMeta, setMeta };

const USERNAME_RE = /^[A-Za-z0-9_]{3,32}$/;
const PASSWORD_MIN = 8;
const SYNC_DEBOUNCE_MS = 5000;

function checkUsername(raw) {
  const value = String(raw ?? '').trim();
  if (!USERNAME_RE.test(value)) throw new Error('用户名需 3–32 位字母、数字或下划线');
  return value;
}

function checkPassword(raw) {
  const value = String(raw ?? '');
  if (value.length < PASSWORD_MIN) throw new Error(`密码至少 ${PASSWORD_MIN} 位`);
  return value;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 同步时间：只到分钟（秒没有信息量，还占宽度）。取不到就是「尚未同步」。 */
function fmtWhen(ts) {
  const value = Number(ts);
  if (!Number.isFinite(value) || value <= 0) return '尚未同步';
  const d = new Date(value);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 本机数据规模与内容指纹：dumpAll 是数据层唯一只读统计入口。
 * 指纹走 syncDigestOf（纯函数），不碰 meta —— 用 store.getSyncPayload 做只读判断会顺手
 * 记一笔导出时间，把设置页的备份提醒静默关掉。
 * bytes 按 UTF-8 字节算（中文 3 字节），与云同步判定超限的口径一致；用字符数会把中文载荷算小。
 */
async function readLocalSummary() {
  try {
    const dump = await dumpAll();
    const counts = {
      weights: dump.weights.length,
      meals: dump.meals.length,
      exercises: dump.exercises.length,
      waters: dump.waters.length,
    };
    const digest = syncDigestOf(dump);
    let bytes = 0;
    try {
      bytes = utf8Bytes(JSON.stringify(digest.payload) ?? '');
    } catch {
      bytes = 0; // 循环引用之类根本发不出去，规模显示 0 就行，别连累整页
    }
    return {
      counts,
      total: counts.weights + counts.meals + counts.exercises + counts.waters,
      bytes,
      checksum: digest.checksum,
      payload: digest.payload, // 上传体积预估要用同一份内容（已经剥过密钥）
    };
  } catch {
    return null; // 统计失败只让数字变成「—」
  }
}

/** 同步状态：锚点（时间 / rev）+ 本机有没有改动。任何一项取不到都不抛。 */
async function readSyncStatus(summary) {
  let state = null;
  try {
    state = await getSyncState();
  } catch {
    state = null;
  }
  const backup = await readConflictBackup(SYNC_STORAGE);
  const rev = Number.isInteger(state?.rev) && state.rev >= 0 ? state.rev : 0;
  const syncedChecksum = typeof state?.checksum === 'string' && state.checksum ? state.checksum : null;
  // 从没成功同步过（没有锚点）= 本机一定有未上传的改动；连本机内容都读不出来才是「不知道」
  const dirty = summary ? (syncedChecksum ? summary.checksum !== syncedChecksum : true) : null;
  return {
    rev,
    savedAt: Number(state?.savedAt) > 0 ? Math.floor(Number(state.savedAt)) : null,
    dirty,
    syncLabel: syncLabelOf(true, state, dirty),
    backupAt: backup ? backup.savedAt : null,
  };
}

/**
 * 上传体积预估：拿当前内容真跑一次编码（含压缩），卡片据此说清「离单次上传上限还有多远」。
 * 只读、不发请求；算不出来（载荷序列化不了之类）就返回 null，卡片少一行而不是整页报错。
 */
async function readUploadPlan(summary, token, baseRev) {
  if (!summary || !summary.payload) return null;
  try {
    const encoded = await encodePayloadForUpload({ payload: summary.payload, token, baseRev });
    return {
      bytes: encoded.bytes,
      rawBytes: encoded.rawBytes,
      limitBytes: Number.isFinite(encoded.limitBytes) ? encoded.limitBytes : PUSH_BODY_LIMIT_BYTES,
      compressed: encoded.compressed === true,
      overLimit: encoded.overLimit === true,
    };
  } catch {
    return null;
  }
}

const SCALE_ROWS = [
  ['weights', '体重'],
  ['meals', '饮食'],
  ['exercises', '运动'],
  ['waters', '饮水'],
];

function createdText(createdAt) {
  const ts = Number(createdAt);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} 创建`;
}

/** 行内 async 流程：异常一律变成一条 toast，不冒泡成未处理的 rejection。 */
function guard(task) {
  return () => {
    Promise.resolve().then(task).catch((error) => toast(messageOf(error), 'error'));
  };
}

function inputBox(props = {}) {
  return el('input', { className: 'input', type: 'text', ...props });
}

function labeled(label, control) {
  return el('label', { className: 'field' }, el('span', { className: 'field__label', text: label }), control);
}

/**
 * 起名弹层：新建与改名共用。
 * onSubmit 抛错时把中文报错原样显示（例如「账号名称不能为空」）并保持弹层打开。
 */
function askName({ title, value, submitText, note, onSubmit }) {
  return openSheet({
    title,
    content: ({ close }) => {
      const input = inputBox({ value: value || '', attr: { maxlength: '20', placeholder: '例如 家人' } });
      const submit = el('button', { className: 'btn btn--primary btn--block', text: submitText });
      submit.addEventListener('click', () => {
        Promise.resolve()
          .then(() => onSubmit(input.value))
          .then((result) => close(result), (error) => toast(messageOf(error), 'error'));
      });
      return el('div', { className: 'col' },
        labeled('账号名称', input),
        note ? el('div', { className: 'muted', text: note }) : null,
        submit,
      );
    },
    actions: [{ text: '取消', value: null }],
  });
}

/**
 * 云账号表单弹层：登录 / 注册 / 找回密码共用。
 * onSubmit 校验失败或后端报错都只把中文提示打出来，弹层保持打开让用户改。
 */
function askCloudForm({ title, note, submitText, fields, onSubmit }) {
  return openSheet({
    title,
    content: ({ close }) => {
      const controls = fields.map((field) => {
        const input = el('input', {
          className: 'input',
          type: field.type || 'text',
          value: field.value ?? '',
          placeholder: field.placeholder || '',
          attr: { autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', ...(field.attr || {}) },
        });
        return { key: field.key, input, node: labeled(field.label, input) };
      });
      const submit = el('button', { className: 'btn btn--primary btn--block', text: submitText });
      submit.addEventListener('click', () => {
        if (submit.disabled) return;
        submit.disabled = true;
        const values = {};
        for (const control of controls) values[control.key] = control.input.value;
        Promise.resolve()
          .then(() => onSubmit(values))
          .then((result) => close(result), (error) => {
            submit.disabled = false;
            toast(messageOf(error), 'error');
          });
      });
      return el('div', { className: 'col' },
        controls.map((control) => control.node),
        note ? el('div', { className: 'muted', text: note }) : null,
        submit,
      );
    },
    actions: [{ text: '取消', value: null }],
  });
}

function copyText(text) {
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    toast('这个浏览器不支持一键复制，请手动抄写', 'info');
    return;
  }
  Promise.resolve(clipboard.writeText(text)).then(
    () => toast('恢复码已复制', 'ok'),
    () => toast('复制失败，请手动抄写', 'error'),
  );
}

/**
 * 恢复码：只出现一次，必须点「我已保存」才算看过。
 * 关掉（× / 遮罩 / Esc 都是 null）就再弹一次——恢复码没存下来就永远找不回密码了。
 */
async function showRecoveryCode({ username, recoveryCode }) {
  let confirmed = false;
  while (!confirmed) {
    const answer = await openSheet({
      title: '请立即保存恢复码',
      content: ({ close }) => el('div', { className: 'col' },
        el('div', { className: 'cloud-code' },
          el('div', { className: 'cloud-code__label', text: `${username || '云账号'} 的恢复码` }),
          el('div', { className: 'cloud-code__value', text: recoveryCode }),
        ),
        el('div', { className: 'muted', text: '恢复码只出现一次：忘了密码只能靠它重置。请抄写或截图后存到安全的地方。' }),
        el('button', { className: 'btn btn--ghost btn--block', text: '复制恢复码', onClick: () => copyText(recoveryCode) }),
        el('button', { className: 'btn btn--primary btn--block', text: '我已保存', onClick: () => close('saved') }),
      ),
      actions: [],
    });
    if (answer === 'saved') confirmed = true;
    else toast('恢复码只出现一次，请点「我已保存」再关闭', 'error');
  }
}

// 手动和自动同步按账号串行。等待期间切号或换了会话就停止。
const jobs = new Map();
function syncAccount({ accountId, transport, token, interactive = false }) {
  const dbName = getDbName();
  const isCurrent = () => getActiveAccount()?.id === accountId && getDbName() === dbName
    && readCloudAuth(accountId)?.token === token;
  const task = Promise.resolve(jobs.get(accountId)).then(() => runSyncOnce({
    accountId, transport, token, storage: SYNC_STORAGE, isCurrent,
    onUnauthorized: expireCloudSession,
    confirmConflict: rev => interactive && confirmDialog({
      title: '两端都有改动',
      message: '云端版本为 rev ' + rev + '。继续会先在本机保存冲突副本，再用云端记录替换当前数据。取消可保留本机记录并先导出备份。',
      okText: '备份并拉取', cancelText: '保留本机',
    }),
  })).finally(() => { if (jobs.get(accountId) === task) jobs.delete(accountId); });
  jobs.set(accountId, task);
  return task;
}

export function installCloudScheduler(transport, onChange) {
  const win = typeof window === 'undefined' ? null : window;
  const owner = getActiveAccount()?.id;
  if (!owner || !win?.HMS || !readCloudAuth(owner)?.token || !isCloudConfigured()) return;
  if (!transport) transport = createCloudTransport({ baseUrl: CLOUD_BASE_URL });
  const previous = win.HMS.cloud;
  const pending = previous?.owner === owner && previous.pending?.();
  previous?.cancel?.();
  const scheduler = createSyncScheduler({
    delayMs: SYNC_DEBOUNCE_MS,
    resolveContext: () => {
      if (getActiveAccount()?.id !== owner) return null;
      const saved = readCloudAuth(owner);
      if (!saved?.token) { onChange?.(); return null; }
      return { accountId: owner, transport, token: saved.token };
    },
    runner: syncAccount,
    onResult: result => {
      if (getActiveAccount()?.id !== owner) return;
      if (!result.ok) toast(result.message, 'error');
      onChange?.();
    },
    onError: error => toast(messageOf(error), 'error'),
  });
  win.HMS.cloud = { owner, schedule: scheduler.schedule, flush: scheduler.flush,
    cancel: scheduler.cancel, pending: scheduler.pending };
  if (pending) scheduler.schedule('local-change');
}

export async function render(root, deps = {}) {
  const ensured = await currentAccount(); // 幂等：一次都没建过账号时先认领老库
  const accounts = listAccounts();
  const current = ensured ?? { id: null, name: '本机', dbName: LEGACY_DB_NAME };
  const activeId = accounts.some((a) => a.id === current.id) ? current.id : null;

  // 云同步依赖：地址来自 js/cloud-config.js；测试可以整份注入（含假 transport，绝不真发请求）
  const cloudUrl = typeof deps.baseUrl === 'string' ? deps.baseUrl : CLOUD_BASE_URL;
  const cloudReady = isCloudConfigured(cloudUrl);
  const transport = deps.transport ?? (cloudReady ? createCloudTransport({ baseUrl: cloudUrl, fetchImpl: deps.fetchImpl }) : null);

  // 同步成功后卡片要就地重画（见 refreshCloudCard）：这几项会按同一套规则重新读一遍，
  // 所以用 let —— 卡片上的结论必须和刚发出的那句 toast 出自同一次读。
  let summary = await readLocalSummary();
  const scale = summary ? summary.counts : null;
  let cloudAuth = cloudReady ? readCloudAuth(current.id) : null;
  let loggedIn = Boolean(cloudAuth?.token);
  let status = await readSyncStatus(summary);
  // 压缩能力 + 上传体积：卡片要如实说明「这次上传会发出去多少字节、离上限还有多远」。
  // 预估真跑一次编码（含压缩），所以显示的是实际会发出去的大小，不是一个拍脑袋的估算。
  const compressionReady = createStreamCompressor() !== null;
  let upload = cloudReady ? await readUploadPlan(summary, cloudAuth?.token ?? '', status.rev) : null;

  root.appendChild(el('div', { className: 'row row--between' },
    el('div', { className: 'col' },
      el('div', { className: 'h1', text: '账号' }),
      el('div', { className: 'muted', text: '每个账号的数据单独保存' }),
    ),
    el('button', { className: 'btn btn--ghost btn--sm', text: '返回设置', onClick: () => go('#/settings') }),
  ));

  // ---- 当前账号 ----
  const legacyCurrent = isLegacy(current);
  const accountPrivacyLine = el('div', { className: 'muted', text: '' });
  const paintAccountPrivacy = () => {
    accountPrivacyLine.textContent = cloudAuth?.needsLogin
      ? '云同步已暂停，请重新登录。未同步的改动仍保存在本机。'
      : loggedIn
      ? `已开启云同步：云端账号 ${cloudAuth.username || cloudAuth.serverId} · 最近成功同步：${fmtWhen(status.savedAt)}（${status.syncLabel === '同步失败' ? '同步失败' : status.dirty === true ? '有未同步改动' : (status.dirty === false ? '已全部同步' : '改动待确认')}）。API Key、登录令牌和照片原件不会同步。`
      : '仅本机保存：数据只存在这台设备的 IndexedDB，不会上传云端（主动拍照识别时仅将压缩照片发往所配接口）。';
  };
  paintAccountPrivacy();
  root.appendChild(el('div', { className: 'card col' },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '当前账号' }),
      el('span', { className: legacyCurrent ? 'pill pill--ok' : 'pill', text: legacyCurrent ? '本机老数据' : '新建的账号' }),
    ),
    el('div', { className: 'account-name', text: String(current.name || '本机') }),
    el('div', { className: 'grid-2 account-stats' },
      SCALE_ROWS.map(([key, label]) => {
        const count = scale ? scale[key] : null;
        const known = Number.isFinite(count);
        // 数据规模：已知条数走 countUp（终值同步落地，滚动只是视觉层），未知就保持「—」。
        const valueNode = el('span', { className: 'stat__value stat__value--sm', text: known ? String(count) : '—' });
        if (known) countUp(valueNode, 0, count, (v) => String(Math.round(v)));
        return el('div', { className: 'stat' },
          el('div', { className: 'stat__line' },
            valueNode,
            known ? el('span', { className: 'stat__unit', text: '条' }) : null,
          ),
          el('div', { className: 'stat__label', text: label }),
        );
      }),
    ),
    accountPrivacyLine,
  ));

  // ---- 云同步 ----
  const cloudCard = buildCloudCard();
  root.appendChild(cloudCard);

  /**
   * 同步成功后卡片就地重画：同一张卡片、同一个位置，只把内容换成刚读到的状态。
   * 只发 toast 不重画会出现「toast 说已上传、状态行还说尚未同步 / 有未同步改动」的自相矛盾；
   * 就地重画比整页重绘更快，也不会把用户已经滚动到的位置弹走。
   */
  async function refreshCloudCard() {
    cloudAuth = cloudReady ? readCloudAuth(current.id) : null;
    loggedIn = Boolean(cloudAuth?.token);
    summary = await readLocalSummary();
    status = await readSyncStatus(summary);
    upload = cloudReady ? await readUploadPlan(summary, cloudAuth?.token ?? '', status.rev) : null;
    paintAccountPrivacy();
    paintActiveBinding?.();
    const next = buildCloudCard();
    cloudCard.replaceChildren(...next.childNodes);
  }

  // ---- 账号列表 ----
  let paintActiveBinding;
  const full = accounts.length >= MAX_ACCOUNTS;
  const listCard = el('div', { className: 'card col' },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '账号列表' }),
      el('div', { className: 'muted', text: `${accounts.length} / ${MAX_ACCOUNTS}` }),
    ),
  );

  const list = el('div', { className: 'account-list' });
  for (const account of accounts) {
    const active = account.id === activeId;
    const legacy = isLegacy(account);
    const identity = legacy ? '本机老数据' : '新建的账号';
    const created = legacy ? '' : createdText(account.createdAt);
    const accountMeta = el('div', { className: 'account-row__meta' });
    const paintBinding = () => {
      const bound = cloudReady ? readCloudAuth(account.id) : null;
      const binding = bound?.needsLogin ? '需重新登录' : bound?.token ? '已登录 ' + (bound.username || '云端账号') : (bound?.serverId ? '已绑定云端' : '');
      accountMeta.textContent = [identity, created, active ? '当前使用' : '点一下切换', binding].filter(Boolean).join(' · ');
    };
    if (active) paintActiveBinding = paintBinding;
    paintBinding();
    list.appendChild(el('div', { className: active ? 'account-row account-row--active' : 'account-row' },
      el('button', { className: 'account-row__main', onClick: guard(() => selectAccount(account)) },
        el('div', { className: 'account-row__name', text: account.name }),
        accountMeta,
      ),
      el('div', { className: 'account-row__acts' },
        el('button', { className: 'account-row__btn', text: '改名', onClick: guard(() => renameFlow(account)) }),
        legacy
          ? el('button', { className: 'account-row__btn account-row__btn--danger', text: '删除', disabled: true, attr: { 'aria-disabled': 'true' } })
          : el('button', { className: 'account-row__btn account-row__btn--danger', text: '删除', onClick: guard(() => removeFlow(account)) }),
      ),
      legacy ? el('div', { className: 'account-row__note', text: '本机数据所在账号不能删除' }) : null,
    ));
  }
  listCard.appendChild(accounts.length ? list : emptyState('还没有可切换的账号', '新建账号', guard(createFlow)));
  listCard.appendChild(el('button', {
    className: 'btn btn--primary btn--block account-new',
    text: full ? `已达上限（${MAX_ACCOUNTS} 个）` : '新建账号',
    disabled: full,
    onClick: guard(createFlow),
  }));
  root.appendChild(listCard);

  if (cloudReady && loggedIn) installCloudScheduler(transport, () => {
    if (root.isConnected && getActiveAccount()?.id === current.id) reflectSyncedState().catch(() => {});
  });

  // ---------- 云同步卡片 ----------

  function buildCloudCard() {
    const card = el('div', { className: 'card col cloud-card' },
      el('div', { className: 'card__head', style: { marginBottom: '0' } },
        el('div', { className: 'card__title', text: '云同步' }),
        cloudReady
          ? el('span', { className: loggedIn ? 'pill pill--ok' : 'pill', text: loggedIn ? '已登录' : cloudAuth?.needsLogin ? '登录已失效' : '未登录' })
          : el('span', { className: 'pill pill--warn', text: '未配置' }),
      ),
    );

    if (!cloudReady) {
      card.appendChild(el('div', { className: 'cloud-note', text: '云同步未配置：填好网关地址后，就能用云账号在别的设备恢复数据。' }));
      card.appendChild(el('div', { className: 'muted', text: '未配置之前不会发出任何网络请求，本机功能一切照旧。' }));
      return card;
    }

    if (cloudAuth?.needsLogin) {
      card.appendChild(el('div', { className: 'cloud-warn', text: '请重新登录原云账号 ' + (cloudAuth.username || '') + '，登录后会重试同步。建议先导出本机备份。' }));
      card.appendChild(el('button', { className: 'btn btn--ghost btn--sm', text: '导出本机备份', onClick: guard(() => exportBackupJSON()) }));
    }
    if (loggedIn || cloudAuth?.needsLogin) {
      card.appendChild(el('div', { className: 'cloud-account' },
        el('span', { className: 'cloud-account__name', text: cloudAuth.username || '云账号' }),
        cloudAuth.serverId ? el('span', { className: 'cloud-account__id', text: `ID ${cloudAuth.serverId}` }) : null,
      ));
    } else {
      card.appendChild(el('div', { className: 'cloud-note', text: '登录后可把本机数据备份到云端，也能在别的设备恢复。' }));
    }

    const rows = [
      ['上次同步', el('span', { className: 'cloud-status__value', text: fmtWhen(status.savedAt) })],
      ['云端版本', el('span', { className: 'cloud-status__value', text: `rev ${status.rev}` })],
      ['本机数据', el('span', { className: 'cloud-status__value', text: summary ? `${summary.total} 条 · ${fmtBytes(summary.bytes)}` : '—' })],
      ['本机改动', status.dirty === null || status.dirty === undefined
        ? el('span', { className: 'cloud-status__value', text: '—' })
        : el('span', { className: status.dirty ? 'pill pill--warn' : 'pill pill--ok', text: status.dirty ? '有未同步改动' : '已全部同步' })],
    ];
    // 上传体积：云端单次上传的上限是硬性的，说清「还剩多少余量」比事后报错有用
    if (upload) {
      rows.push(['上传体积', el('span', {
        className: 'cloud-status__value',
        text: `${fmtBytes(upload.bytes)} / 上限 ${fmtBytes(upload.limitBytes)}${upload.compressed ? '（已压缩）' : ''}`,
      })]);
    }
    card.appendChild(el('div', { className: 'cloud-status' },
      rows.map(([label, value]) => el('div', { className: 'cloud-status__row' },
        el('span', { className: 'cloud-status__label', text: label }),
        value,
      )),
    ));

    if (status.backupAt) {
      card.appendChild(el('div', { className: 'cloud-warn', text: `存在冲突副本：${fmtWhen(status.backupAt)} 的本机数据已在本机备份（冲突时不会静默覆盖），需要时可在设置页导出查看。` }));
    }

    if (upload?.overLimit) {
      card.appendChild(el('div', { className: 'cloud-warn' },
        el('div', { text: `本机数据已超出单次上传上限（${fmtBytes(upload.limitBytes)}）：同步已阻止且未丢失任何记录。请先导出备份。` }),
        el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '立即导出 JSON 备份', onClick: guard(() => exportBackupJSON()) }),
      ));
    } else if (upload && upload.bytes > upload.limitBytes * 0.7) {
      card.appendChild(el('div', { className: 'cloud-warn' },
        el('div', { text: `本机数据已用到单次上传上限的 ${Math.round((upload.bytes / upload.limitBytes) * 100)}%：建议提前导出备份。` }),
        el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '提前导出备份', onClick: guard(() => exportBackupJSON()) }),
      ));
    }
    if (!compressionReady) {
      card.appendChild(el('div', { className: 'cloud-note', text: '当前环境不支持压缩上传（老浏览器）：数据超过单次上传上限时无法同步，建议先导出备份或换一台设备。' }));
    }

    // 注册时拿到了恢复码但用户还没点「我已保存」（比如中途切了页面）：在本机留着，随时能再看一次
    if (cloudAuth?.pendingRecoveryCode) {
      card.appendChild(el('div', { className: 'cloud-warn' },
        el('div', { text: '恢复码还没确认保存：它只出现一次，忘了密码只能靠它。' }),
        el('button', { className: 'btn btn--ghost btn--block', text: '查看恢复码', onClick: guard(reviewRecoveryCode) }),
      ));
    }

    if (loggedIn) {
      card.appendChild(el('button', { className: 'btn btn--primary btn--block', text: '立即同步', onClick: guard(() => syncNow()) }));
      card.appendChild(el('button', { className: 'btn btn--ghost btn--block', text: '退出登录', onClick: guard(logoutFlow) }));
    } else {
      card.appendChild(el('div', { className: 'cloud-actions' },
        el('button', { className: 'btn btn--primary', text: cloudAuth?.needsLogin ? '重新登录' : '登录', onClick: guard(() => loginFlow(cloudAuth?.username || '')) }),
        cloudAuth?.serverId ? null : el('button', { className: 'btn btn--ghost', text: '注册', onClick: guard(() => registerFlow()) }),
      ));
      card.appendChild(el('button', { className: 'btn btn--ghost btn--block', text: '找回密码', onClick: guard(() => resetFlow()) }));
    }
    return card;
  }

  // ---------- 云同步流程 ----------

  /** 同步一次：结果一律提示成一句中文（成功绿色 / 失败红色），绝不抛。 */
  async function syncNow({ token } = {}) {
    const saved = readCloudAuth(current.id);
    const useToken = token || saved?.token;
    if (!useToken) {
      await reflectSyncedState();
      toast(saved?.needsLogin ? '登录已失效，请重新登录' : '请先登录云账号', 'error');
      return null;
    }
    window.HMS.cloud?.cancel?.();
    const result = await syncAccount({ accountId: current.id, transport, token: useToken, interactive: true });
    if (getActiveAccount()?.id !== current.id) return result;
    toast(result.message, result.ok ? 'ok' : 'error');
    if (result.error === 'unauthorized') window.HMS.cloud?.cancel?.();
    await reflectSyncedState();
    return result;
  }

  /**
   * 同步成功后的界面收尾：先把云同步卡片就地重画（状态行立刻变成与 toast 同一个结论），
   * 再让外壳重画一次整页（本机数据规模、上传体积这些跟着同步一起变）。
   * 两次重画都单独兜住异常：重画出问题最多让界面陈旧一帧，绝不能把已经成功的同步报成失败。
   */
  async function reflectSyncedState() {
    try {
      await refreshCloudCard();
    } catch {
      /* 卡片重画失败：状态行最多陈旧，同步结果依然是成功的 */
    }
    try {
      await refresh();
    } catch {
      /* 外壳重绘失败同样只影响这一帧的显示 */
    }
  }

  async function loginFlow(presetUsername = '') {
    const result = await askCloudForm({
      title: '登录云账号',
      note: '登录后本机数据会同步到云端，也能在别的设备恢复。',
      submitText: '登录',
      fields: [
        { key: 'username', label: '用户名', value: presetUsername, placeholder: '注册时用的用户名' },
        { key: 'password', label: '密码', type: 'password', placeholder: `至少 ${PASSWORD_MIN} 位`, attr: { autocomplete: 'current-password' } },
      ],
      onSubmit: async (values) => {
        const username = checkUsername(values.username);
        const password = checkPassword(values.password);
        const res = await transport.login({ username, password });
        if (!res || res.ok !== true) throw new Error(res?.message || '登录失败，请检查用户名和密码');
        const token = String(res.token ?? '').trim();
        if (!token) throw new Error('登录成功但没有拿到令牌，请联系云端管理员');
        const userId = String(res.userId ?? '').trim();
        const bound = readCloudAuth(current.id)?.serverId || current.serverId;
        if (getActiveAccount()?.id !== current.id) throw new Error('本机账号已切换，请重新登录');
        if (bound && String(bound) !== userId) throw new Error('请使用原云账号登录。其他云账号请新建本机账号后再登录。');
        if (Number(res.expiresAt) > 0 && Number(res.expiresAt) <= Date.now()) throw new Error('登录已过期，请检查设备时间并重新登录');
        return { username, token, userId, expiresAt: res.expiresAt };
      },
    });
    if (!result) return null;

    if (getActiveAccount()?.id !== current.id) return null;
    const saved = writeCloudAuth(current.id, {
      username: result.username,
      serverId: result.userId,
      token: result.token,
      expiresAt: result.expiresAt,
    });
    if (!saved?.token) throw new Error('无法保存登录状态，请检查本机存储权限');
    if (result.userId) bindAccountServerId(current.id, result.userId);
    installCloudScheduler(transport);
    toast(`已登录：${result.username}`, 'ok');
    const synced = await syncNow({ token: result.token }); // 登录成功立刻同步一次
    await refresh();
    return synced;
  }

  async function registerFlow() {
    const result = await askCloudForm({
      title: '注册云账号',
      note: '恢复码只会出现一次，请务必保存：忘了密码只能靠它',
      submitText: '注册',
      fields: [
        { key: 'username', label: '用户名', placeholder: '3–32 位字母、数字或下划线', attr: { maxlength: '32', autocomplete: 'username' } },
        { key: 'password', label: '密码', type: 'password', placeholder: `至少 ${PASSWORD_MIN} 位`, attr: { autocomplete: 'new-password' } },
        { key: 'confirm', label: '再输一次密码', type: 'password', attr: { autocomplete: 'new-password' } },
      ],
      onSubmit: async (values) => {
        const username = checkUsername(values.username);
        const password = checkPassword(values.password);
        if (password !== values.confirm) throw new Error('两次输入的密码不一致');
        const res = await transport.register({ username, password });
        if (!res || res.ok !== true) throw new Error(res?.message || '注册失败，请稍后再试');
        const recoveryCode = String(res.recoveryCode ?? '').trim();
        if (!recoveryCode) throw new Error('注册成功但没有拿到恢复码，请联系云端管理员');
        return { username, userId: String(res.userId ?? '').trim(), recoveryCode };
      },
    });
    if (!result) return null;

    // 先落「绑定」再谈恢复码：用户中途切页也不会连账号绑定都丢
    if (result.userId) {
      writeCloudAuth(current.id, { serverId: result.userId, username: result.username });
      bindAccountServerId(current.id, result.userId);
    }
    writeCloudAuth(current.id, { pendingRecoveryCode: result.recoveryCode });
    await showRecoveryCode(result); // 不点「我已保存」不算看过，恢复码只出现一次
    writeCloudAuth(current.id, { pendingRecoveryCode: '' });
    await refresh();
    toast(`注册成功：${result.username}，请用新密码登录`, 'ok');
    return loginFlow(result.username); // 注册不返回令牌，顺手把用户名带进登录框
  }

  async function resetFlow(presetUsername = '') {
    const result = await askCloudForm({
      title: '用恢复码找回密码',
      note: '恢复码只在注册时出现一次；忘了密码只能靠它重置。',
      submitText: '重置密码',
      fields: [
        { key: 'username', label: '用户名', value: presetUsername, placeholder: '注册时用的用户名' },
        { key: 'recoveryCode', label: '恢复码', placeholder: '注册时保存的那一串' },
        { key: 'newPassword', label: '新密码', type: 'password', placeholder: `至少 ${PASSWORD_MIN} 位`, attr: { autocomplete: 'new-password' } },
      ],
      onSubmit: async (values) => {
        const username = checkUsername(values.username);
        const recoveryCode = String(values.recoveryCode ?? '').trim();
        if (!recoveryCode) throw new Error('请填写恢复码');
        const newPassword = checkPassword(values.newPassword);
        const res = await transport.reset({ username, recoveryCode, newPassword });
        if (!res || res.ok !== true) throw new Error(res?.message || '重置失败，请检查用户名和恢复码');
        return { username };
      },
    });
    if (!result) return null;

    toast('密码已重置，请用新密码登录', 'ok');
    return loginFlow(result.username);
  }

  /** 恢复码还没确认保存时再看一次：同一套「必须点我已保存」的弹层，确认后从本机抹掉。 */
  async function reviewRecoveryCode() {
    const saved = readCloudAuth(current.id);
    if (!saved?.pendingRecoveryCode) {
      toast('恢复码已经确认保存过了', 'info');
      return;
    }
    await showRecoveryCode({ username: saved.username, recoveryCode: saved.pendingRecoveryCode });
    writeCloudAuth(current.id, { pendingRecoveryCode: '' });
    await refresh();
    toast('恢复码已确认保存', 'ok');
  }

  async function logoutFlow() {
    const ok = await confirmDialog({
      title: '退出云账号？',
      message: '退出后本机数据仍在，只是不再自动同步到云端。',
      okText: '退出登录',
    });
    if (!ok) return;
    if (!clearCloudToken(current.id)) throw new Error('无法清除登录状态，请检查存储权限');
    window.HMS.cloud?.cancel?.();
    delete window.HMS.cloud; // 只清令牌：本机数据与「已绑定云端」的记录都留着
    clearWidgetSummary();
    cancelNativeReminders();
    await refresh();
    toast('已退出登录，本机数据未动', 'ok');
  }

  // ---------- 本机账号操作 ----------

  async function selectAccount(account) {
    if (account.id === activeId) {
      toast('已经在这个账号');
      return;
    }
    clearWidgetSummary();
    cancelNativeReminders();
    window.HMS.cloud?.cancel?.();
    delete window.HMS.cloud;
    await switchAccount(account.id); // 换库：库名跟着账号走，页面按新库重画
    await refresh();
    toast(`已切换到 ${account.name}`, 'ok');
  }

  async function createFlow() {
    const created = await askName({
      title: '新建账号',
      value: '',
      submitText: '创建并切换',
      note: '新账号从空数据开始，与现在的数据互不影响',
      onSubmit: (name) => createAccount({ name }),
    });
    if (!created || typeof created !== 'object') return; // 用户取消：什么都没发生
    await switchAccount(created.id);
    await refresh();
    toast('新账号从空数据开始', 'ok');
  }

  async function renameFlow(account) {
    const renamed = await askName({
      title: '重命名账号',
      value: account.name,
      submitText: '保存名称',
      onSubmit: (name) => renameAccount(account.id, name),
    });
    if (!renamed || typeof renamed !== 'object') return;
    await refresh();
    toast(`已改名为 ${renamed.name}`, 'ok');
  }

  async function removeFlow(account) {
    const ok = await confirmDialog({
      title: `删除账号「${account.name}」？`,
      message: '该账号的数据会从本机删除，且无法恢复。',
      okText: '删除',
    });
    if (!ok) return;
    await removeAccount(account.id);
    let next = null;
    if (account.id === activeId) {
      // 删掉的正是当前账号：回到目录里的下一个账号（通常是认领老库的那个）
      next = await currentAccount();
      if (next) await switchAccount(next.id);
    }
    await refresh();
    toast(next ? `已删除「${account.name}」，已切回「${next.name}」` : `已删除「${account.name}」`, 'ok');
  }

  // 动效接线（与今日页 / 饮食页同一套）：卡片错峰入场 + 页面作用域（点击手感）。
  staggerEnter(Array.from(root.childNodes || []).filter((node) => node.classList && node.classList.contains('card')), { stepMs: 40 });
  armPageMotion(root);
}
