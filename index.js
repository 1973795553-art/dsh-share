/**
 * dsh-share —— 多 DSH 账号协同（上下文 / 文件 / 计划 / 共享工作区）
 *
 * M0：host 骨架
 *   - 持久身份（X25519 密钥对，peerId = 指纹前 8 字符）
 *   - 组控制面骨架（建组 / 组码 / 一次性加入票）
 *   - HTTP 控制面：/dsh-share/api/*
 *   - 工具 share_status
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { createSocket } from 'node:dgram'
import http from 'node:http'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, hostname, networkInterfaces, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

export const name = 'dsh-share'
export const inject = ['tools', 'webServer']

export const VERSION = '0.23.4'
/* 发布仓库：更新按钮默认从这里（及其国内镜像）拉 Release 包 */
export const GITHUB_REPO = '1973795553-art/dsh-share'
export const GITHUB_RELEASE_ASSET = 'dsh-share.tar.gz'
/* 顺序按实测速度排，只留实测可用的：ghfast.top / hub.gitmirror.com 已连不上，一并删掉，
   免得每次更新先白等十几秒连接超时。gh-proxy 优先，ghproxy.net 兜底，直连最后。 */
export const GITHUB_DOWNLOAD_MIRRORS = [
  'https://gh-proxy.com/',
  'https://ghproxy.net/',
  '',
]
/* api.kkgithub.com 证书过期（CERT_HAS_EXPIRED），ghfast.top 的 API 镜像 8s 超时，同样去掉 */
export const GITHUB_API_MIRRORS = [
  'https://api.github.com/',
  'https://gh-proxy.com/https://api.github.com/',
]
export const MAX_MEMBERS = 6
export const MAX_AVATAR_CHARS = 700_000
export const LEASE_TTL_MS = 45_000
export const HEARTBEAT_MS = 15_000
export const PACKAGE_NAME = '@local/dsh-share'

/* ───────────────────────── 身份 ───────────────────────── */

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function identityPaths() {
  const dir = join(dshHome(), 'dsh-share')
  return { dir, file: join(dir, 'identity.json') }
}

function uidRegistryPath() {
  return join(dshHome(), 'dsh-share', 'uid-registry.json')
}

/* ---- 本地会合：同一台机器上的多个 DSH 实例通过临时目录互相发现 ---- */

function rendezvousDir() {
  return join(tmpdir(), 'dsh-share-presence')
}

function rendezvousFile(state) {
  return join(rendezvousDir(), state.identity.peerId + '.json')
}

function publishPresence(state) {
  try {
    mkdirSync(rendezvousDir(), { recursive: true })
    const snapshot = {
      peerId: state.identity.peerId,
      fingerprint: state.identity.fingerprint,
      name: peerView(state).name,
      uid: state.identity.uid ?? null,
      ordinal: state.identity.ordinal ?? null,
      avatar: peerView(state).avatar ?? null,
      httpPort: state.httpPort ?? null,
      peerPort: state.peerPort ?? null,
      lanPort: state.lan?.port ?? null,
      pairCode: state.pairCode?.code ?? null,
      pairExpiresAt: state.pairCode?.expiresAt ?? null,
      host: hostname(),
      at: Date.now(),
    }
    writeFileSync(rendezvousFile(state), JSON.stringify(snapshot))
  } catch {
    /* 会合文件失败不影响主流程 */
  }
}

function startRendezvous(state, logger) {
  if (state.rendezvousTimer) return
  const tick = () => {
    try {
      publishPresence(state)
      if (!state.presencePruneAt || Date.now() - state.presencePruneAt > 30_000) {
        state.presencePruneAt = Date.now()
        prunePresence(state)
      }
    } catch (error) {
      logger?.debug?.('dsh-share: 会合 heartbeat 失败 ' + String(error?.message ?? error))
    }
  }
  tick()
  state.rendezvousTimer = setInterval(tick, 2000)
  if (typeof state.rendezvousTimer.unref === 'function') state.rendezvousTimer.unref()
}

function stopRendezvous(state) {
  if (state.rendezvousTimer) {
    clearInterval(state.rendezvousTimer)
    state.rendezvousTimer = null
  }
  unpublishPresence(state)
}

function prunePresence(state) {
  try {
    const dir = rendezvousDir()
    if (!existsSync(dir)) return
    const now = Date.now()
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      if (name === `${state.identity.peerId}.json`) continue
      const file = join(dir, name)
      try {
        if (now - statSync(file).mtimeMs > 60_000) rmSync(file, { force: true })
      } catch {
        /* 忽略 */
      }
    }
  } catch {
    /* 忽略 */
  }
}

function unpublishPresence(state) {
  try {
    rmSync(rendezvousFile(state), { force: true })
  } catch {
    /* 忽略 */
  }
}

function scanLocalPeers(state) {
  const out = []
  try {
    const dir = rendezvousDir()
    if (!existsSync(dir)) return out
    const now = Date.now()
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const file = join(dir, name)
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'))
        if (!raw || raw.peerId === state.identity.peerId) continue
        if (!raw.at || now - raw.at > 15_000) continue
        out.push({
          peerId: raw.peerId,
          fingerprint: raw.fingerprint ?? null,
          name: raw.name ?? raw.peerId,
          uid: raw.uid ?? null,
          ordinal: raw.ordinal ?? null,
          avatar: raw.avatar ?? null,
          host: '127.0.0.1',
          port: raw.httpPort ?? null,
          lanPort: raw.lanPort ?? null,
          pairCode: raw.pairCode ?? null,
          local: true,
          lastSeen: raw.at,
        })
      } catch {
        /* 坏文件跳过 */
      }
    }
  } catch {
    /* 忽略 */
  }
  return out
}

/**
 * 分配插件 UID：首次启用时生成一次，之后永久固定，用来在排错时定位到具体的人。
 * 形态 DSU-YYMMDDHHmm-XXXXXX：前缀是启用时间（可排序），后缀是机器指纹摘要（跨机器不撞号）。
 */
/** 新安装的 UID：随机 8 位；00000001 保留给号主本人，其他安装不会抽到它 */
function mintUid() {
  for (let i = 0; i < 16; i += 1) {
    const value = randomBytes(4).readUInt32BE(0) % 100000000
    const uid = String(value).padStart(8, '0')
    if (uid !== OWNER_UID) return uid
  }
  return '00000002'
}


/** 取一个可选服务：直接属性优先，再退回 ctx.get 与根上下文 */
function optionalService(ctx, name) {
  try {
    if (ctx && ctx[name]) return ctx[name]
    const local = ctx?.get?.(name)
    if (local) return local
    const root = ctx?.root?.get?.(name)
    if (root) return root
  } catch {
    /* 服务不可用 */
  }
  return null
}

/** 深挖 DSH 账号服务状态：把 getProfile 的真实返回/异常原文交给 UI，不再只说「未取到」 */
async function probeDshAccount(ctx) {
  const report = { at: new Date().toISOString(), service: false, error: null }
  const account = optionalService(ctx, 'deepseekAccount')
  report.service = Boolean(account)
  if (!account) {
    report.error = 'deepseekAccount 服务不可用：这个 DSH profile 可能没挂账号服务（例如自定义 provider）'
    return report
  }
  report.methods = Object.keys(account).filter((key) => typeof account[key] === 'function')
  try {
    const outcome = await account.getProfile({
      version: VERSION,
      locale: 'zh-CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    })
    report.profile =
      outcome === null
        ? null
        : {
            status: outcome?.status ?? null,
            name: outcome?.value?.name ?? null,
            id: outcome?.value?.id ?? null,
            avatar: Boolean(outcome?.value?.avatarUrl),
          }
    report.profileRaw = outcome === null ? 'null（未登录，或查询期间授权发生变化）' : JSON.stringify(outcome).slice(0, 400)
  } catch (error) {
    report.profileError = String(error?.message ?? error)
  }
  try {
    const session = typeof account.getPlatformSession === 'function' ? await account.getPlatformSession() : null
    report.platformSession = session ? { present: true, userId: session.userId ?? null, origin: session.origin } : { present: false }
  } catch (error) {
    report.platformSessionError = String(error?.message ?? error)
  }
  try {
    const view = typeof account.getState === 'function' ? await account.getState() : null
    report.state = view ? { status: view.status ?? null, attempt: view.attempt?.phase ?? null } : null
  } catch (error) {
    report.stateError = String(error?.message ?? error)
  }
  return report
}

/** 可选：向 relay 申请全局递增序号；没配 relay 就用固定码本身做标识 */
async function allocateGlobalSeq(state, logger) {
  if (Number.isInteger(state.identity.uidSeq)) return state.identity.uidSeq
  if (state.uidSeqTriedAt && Date.now() - state.uidSeqTriedAt < 60_000) return null
  state.uidSeqTriedAt = Date.now()
  const relay = state.settings?.relayUrl ?? process.env.DSH_SHARE_RELAY ?? null
  if (!relay) return null
  try {
    const res = await fetch(relay.replace(/\/+$/, '') + '/dsh-share/api/uid/allocate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        installId: String(state.identity.fingerprint ?? '').slice(0, 16),
        uid: state.identity.uid,
        name: peerView(state).name,
        installedAt: state.identity.installedAt ?? null,
      }),
    })
    const info = await res.json().catch(() => null)
    if (info?.ok && Number.isInteger(info.seq)) {
      state.identity.uidSeq = info.seq
      if (state.identity.uidPinned !== true) {
        const next = String(info.seq).padStart(8, '0')
        if (state.identity.uid !== next) {
          const previous = state.identity.uid
          state.identity.uid = next
          state.identity.legacyUids = [...(Array.isArray(state.identity.legacyUids) ? state.identity.legacyUids : []), previous]
        }
      }
      persistIdentity(state.identity, logger)
      return info.seq
    }
  } catch {
    /* relay 不可用：静默回落到固定码 */
  }
  return null
}

/** 号主本人的固定 UID，其他安装随机分配，不会覆盖它 */
const OWNER_UID = '00000001'

let dshProfileCache = { at: 0, value: null }

/** 读 DSH 账号真实昵称与头像（Platform users/current 的 id_profile） */
async function readDshProfile(ctx, logger) {
  const now = Date.now()
  if (now - dshProfileCache.at < 60_000) return dshProfileCache.value
  const account = optionalService(ctx, 'deepseekAccount')
  if (!account || typeof account.getProfile !== 'function') {
    dshProfileCache = { at: now, value: null, available: false, error: 'deepseekAccount 服务不可用' }
    return null
  }
  try {
    const outcome = await account.getProfile({
      version: VERSION,
      locale: 'zh-CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    })
    let value = outcome && outcome.status === 'ready' ? outcome.value : null
    let reason = outcome && outcome.status !== 'ready' ? String(outcome.status ?? 'not-ready') : null
    if (!value && typeof account.getState === 'function') {
      try {
        const view = await account.getState()
        const candidate = view?.profile ?? view?.account ?? view?.user ?? null
        if (candidate && (candidate.name || candidate.nickname)) value = candidate
        if (!value) reason = reason ?? (view?.status ? 'state-' + view.status : 'state-empty')
      } catch (error) {
        reason = reason ?? String(error?.message ?? error)
      }
    }
    const profile = value
      ? {
          name: typeof value.name === 'string' && value.name ? value.name : typeof value.nickname === 'string' && value.nickname ? value.nickname : null,
          avatar: typeof value.avatarUrl === 'string' && value.avatarUrl ? value.avatarUrl : typeof value.avatar === 'string' && value.avatar ? value.avatar : null,
          accountId: value.id == null ? null : String(value.id),
        }
      : null
    if (!profile) {
      dshProfileCache = { at: now, value: null, available: true, error: reason ?? '未登录或未取到' }
      return null
    }
    dshProfileCache = { at: now, value: profile, available: true, error: null }
    return profile
  } catch (error) {
    logger?.warn?.('dsh-share: 读取 DSH 账号失败：' + String(error?.message ?? error))
    dshProfileCache = { at: now, value: null, available: true, error: String(error?.message ?? error) }
    return null
  }
}

/** 把 DSH 账号资料同步进本机身份；用户手动改过名（nameSource=user）不覆盖 */
async function syncDshProfile(ctx, state, logger, force = false) {
  if (force) dshProfileCache = { at: 0, value: null }
  const profile = await readDshProfile(ctx, logger)
  state.dshProfile = profile
  state.accountProbe = { available: dshProfileCache.available === true, error: dshProfileCache.error ?? null }
  const identity = state.identity
  if (profile) {
    identity.dshName = profile.name
    identity.dshAvatar = profile.avatar
    identity.dshAccountId = profile.accountId
    const takeDsh = force || identity.nameSource !== 'user'
    if (takeDsh) {
      identity.nameSource = 'dsh'
      if (profile.name) identity.name = profile.name
    }
  }
  try {
    persistIdentity(identity, logger)
  } catch {
    /* 落盘失败不影响内存状态 */
  }
  return profile
}

function createIdentity(logger) {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const pubRaw = Buffer.from(spki.subarray(spki.length - 32))
  const fingerprint = createHash('sha256').update(pubRaw).digest('hex')
  return {
    peerId: fingerprint.slice(0, 8),
    fingerprint,
    uid: mintUid(fingerprint),
    name: hostname(),
    nameSource: 'hostname',
    avatar: null,
    dshName: null,
    dshAvatar: null,
    dshAccountId: null,
    publicKey: pubRaw.toString('base64'),
    privateKey: Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' })).toString('base64'),
    createdAt: new Date().toISOString(),
    installedAt: new Date().toISOString(),
  }
}

function persistIdentity(identity, logger) {
  try {
    const { dir, file } = identityPaths()
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, JSON.stringify(identity, null, 2), { mode: 0o600 })
    return true
  } catch (error) {
    logger?.warn?.(`dsh-share: 无法落盘身份，仅本进程有效：${error?.message ?? error}`)
    return false
  }
}

/** 老身份文件补齐 uid / name / avatar 三个字段 */
function withProfile(identity, logger) {
  let dirty = false
  if (typeof identity.name !== 'string' || identity.name === '') {
    identity.name = hostname()
    dirty = true
  }
  if (!('avatar' in identity)) {
    identity.avatar = null
    dirty = true
  }
  if (typeof identity.nameSource !== 'string') {
    identity.nameSource = 'hostname'
    dirty = true
  }
  if (!('dshName' in identity)) {
    identity.dshName = null
    identity.dshAvatar = null
    identity.dshAccountId = null
    dirty = true
  }
  if (!identity.installedAt) {
    identity.installedAt = identity.createdAt ?? new Date().toISOString()
    dirty = true
  }
  if (identity.uidPinned === true && typeof identity.uid === 'string' && /^\d{8}$/.test(identity.uid)) {
    // 号主固定号：任何迁移都不动它
  } else if (!/^\d{8}$/.test(String(identity.uid ?? '')) || String(identity.uid) === OWNER_UID) {
    if (identity.uid !== undefined && identity.uid !== null) {
      identity.legacyUids = [...(Array.isArray(identity.legacyUids) ? identity.legacyUids : []), String(identity.uid)]
    }
    identity.uid = OWNER_UID === String(identity.uid) ? OWNER_UID : mintUid()
    dirty = true
  }
  if (dirty) persistIdentity(identity, logger)
  return identity
}

function loadIdentity(logger) {
  const { file } = identityPaths()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw?.peerId && raw?.publicKey && raw?.privateKey) return withProfile(raw, logger)
  } catch {
    /* 首次运行或文件损坏：重建 */
  }
  const identity = createIdentity(logger)
  persistIdentity(identity, logger)
  return identity
}

/* ───────────────────────── 组码 ───────────────────────── */

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // 去掉 I O 0 1

function randomCode(length) {
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length]
  return out
}

function normalizeCode(input) {
  return String(input ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

/* ───────────────────────── 状态 ───────────────────────── */

function createState(identity) {
  return {
    identity,
    group: null,
    lease: null,
    peerEndpoints: new Map(),
    reach: new Map(),
    link: new Map(),
    outbox: [],
    received: [],
    sharedWorkspaces: [],
    client: { loaded: false, at: null, stage: null, userAgent: null },
    settings: loadSettings(),
    inbox: [],
    lanPeers: new Map(),
    pairCode: null,
    lan: null,
    httpPort: null,
    startedAt: new Date().toISOString(),
  }
}

/* ───────────────────────── HTTP 辅助 ───────────────────────── */

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

async function readJsonBody(request) {
  try {
    const text = await request.text()
    if (!text) return {}
    return JSON.parse(text)
  } catch {
    return null
  }
}

/* ───────────────────────── 控制面 ───────────────────────── */

const SETTINGS_FILE = join(homedir(), '.dsh', 'dsh-share', 'settings.json')
const DEFAULT_SETTINGS = { showSharedWorkspaces: true }

function loadSettings() {
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    return { ...DEFAULT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

function saveSettings(next) {
  mkdirSync(dirname(SETTINGS_FILE), { recursive: true })
  writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf8')
  return next
}

function peerView(state) {
  const identity = state.identity
  const profile = state.dshProfile ?? null
  const useDsh = identity.nameSource !== 'user'
  const name = useDsh ? profile?.name || identity.name : identity.name
  const avatar = identity.avatar ?? (useDsh ? profile?.avatar ?? null : null)
  return {
    peerId: identity.peerId,
    fingerprint: identity.fingerprint,
    uid: identity.uid,
    uidSeq: identity.uidSeq ?? null,
    ordinal: identity.ordinal ?? null,
    installedAt: identity.installedAt ?? null,
    name,
    avatar,
    nameSource: identity.nameSource ?? 'hostname',
    accountId: identity.dshAccountId ?? null,
    dshName: profile?.name ?? identity.dshName ?? null,
    dshAvatar: profile?.avatar ?? identity.dshAvatar ?? null,
  }
}

const SHARED_WORKSPACE_MARK = '\u25C8 ' // ◈ 纯文本前缀，避免改动 React 托管的侧栏 DOM
const SHARED_WORKSPACE_BASE = '共享工作区'
function sharedWorkspaceTitle(title) {
  const base = String(title ?? '').trim() || SHARED_WORKSPACE_BASE
  return base.startsWith(SHARED_WORKSPACE_MARK) ? base : SHARED_WORKSPACE_MARK + base
}

/* 自己发起的共享工作区（origin 为空、sharedBy 不是 peer）才允许再次分享 */
function sharedEntryOwned(entry) {
  if (!entry) return true
  if (entry.origin) return false
  if (entry.dir && !entry.path) return false
  if (entry.sharedBy === 'peer' || entry.sharedBy === 'remote') return false
  return true
}

function findSharedEntry(state, root) {
  const target = String(root ?? '')
  if (!target) return null
  return (
    (state.sharedWorkspaces ?? []).find(
      (entry) => entry && (entry.path === target || entry.dir === target),
    ) ?? null
  )
}

/* 默认名：共享工作区1、共享工作区2 …… 跳过已被占用的序号 */
function nextSharedWorkspaceTitle(state) {
  const used = new Set()
  let count = 0
  for (const entry of state.sharedWorkspaces ?? []) {
    if (!entry || !sharedEntryOwned(entry)) continue
    count += 1
    const title = String(entry.title ?? '').trim()
    const m = new RegExp('^' + SHARED_WORKSPACE_BASE + '(\\d+)$').exec(title)
    if (m) used.add(Number(m[1]))
    else if (title) used.add('\u0000' + title)
  }
  let n = 1
  while (used.has(n)) n += 1
  return SHARED_WORKSPACE_BASE + n
}

/* 用户输入优先；其次沿用同一路径已有的名字；最后才自动递增 */
function resolveSharedWorkspaceTitle(state, root, wanted) {
  const custom = String(wanted ?? '').trim()
  if (custom) return custom
  const existing = findSharedEntry(state, root)
  const kept = String(existing?.title ?? '').trim()
  if (kept && sharedEntryOwned(existing)) return kept
  return nextSharedWorkspaceTitle(state)
}

function statusPayload(state) {
  if (state.outbox?.length && Date.now() - Number(state.outboxFlushAt ?? 0) > 5000) {
    state.outboxFlushAt = Date.now()
    flushOutbox(state).catch(() => {})
  }
  return {
    ok: true,
    version: VERSION,
    peer: peerView(state),
    group: state.group,
    lease: leaseView(state),
    limits: { maxMembers: MAX_MEMBERS, leaseTtlMs: LEASE_TTL_MS, heartbeatMs: HEARTBEAT_MS },
    received: state.received.slice(-20),
    sharedWorkspaces: (state.sharedWorkspaces ?? [])
      .filter(
        (entry, index, all) => all.findIndex((other) => (other.path ?? other.dir) === (entry.path ?? entry.dir)) === index,
      )
      .map((entry) => ({ ...entry, owned: sharedEntryOwned(entry), sync: syncView(state, entry) })),
    nextWorkspaceTitle: nextSharedWorkspaceTitle(state),
    syncDefaults: state.syncDefaults ?? { interval: 30 },
    hostWorkspace: defaultWorkspaceDir(state),
    update: { version: VERSION, restartRequired: state.restartRequired ?? null, source: state.settings?.updateSource ?? null },
    client: state.client,
    settings: state.settings,
    account: state.accountProbe ?? null,
    inbox: state.inbox ?? [],
    peers: lanPeersView(state),
    reach: Object.fromEntries([...(state.reach ?? new Map()).entries()]),
    link: Object.fromEntries([...(state.link ?? new Map()).entries()]),
    outbox: (state.outbox ?? []).map((item) => ({ id: item.id, kind: item.kind, peerId: item.peerId, tries: item.tries, dead: Boolean(item.dead) })),
    lanMulticast: Boolean(state.lanStats?.multicast),
    localPeers: localPeersView(state),
    pair: pairCodeView(state),
    httpPort: state.httpPort ?? null,
    peerPort: state.peerPort ?? null,
    peerPortError: state.peerPortError ?? null,
    presence: Boolean(state.lan),
    startedAt: state.startedAt,
  }
}

function createGroup(state, input) {
  const label = String(input?.name ?? '').trim() || `${state.identity.name} 的协作组`
  const groupId = randomUUID()
  const tickets = Array.from({ length: MAX_MEMBERS - 1 }, () => ({
    ticket: randomCode(10),
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    used: false,
  }))
  const group = {
    groupId,
    name: label,
    groupCode: randomCode(8),
    ownerPeerId: state.identity.peerId,
    ownerName: state.identity.name,
    createdAt: new Date().toISOString(),
    lockEnabled: true,
    workspace: null,
    members: [
      {
        peerId: state.identity.peerId,
        name: peerView(state).name,
        avatar: peerView(state).avatar ?? null,
        uid: state.identity.uid ?? null,
        installedAt: state.identity.installedAt ?? null,
        ordinal: 1,
        role: 'owner',
        online: true,
        load: 0,
        trust: 'self',
        dispatchEnabled: false,
      },
    ],
    tickets,
  }
  group.secret = group.secret ?? state.secret
  setGroup(state, group)
  return group
}

/* ───────────────────────── 工具 ───────────────────────── */

function registerTools(ctx, state) {
  const dispose = ctx.tools.register({
    name: 'share_status',
    description:
      'Show this DSH account collaboration status: local peer identity, current group, members, workspace lease and pending incoming shares.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    async execute() {
      return statusPayload(state)
    },
  })
  ctx.effect(() => () => dispose())
}

/* ───────────────────────── 跨网络：隧道 + 邀请串 + 可选 relay ───────────────────────── */

const CF_CANDIDATES = [
  join(homedir(), '.dsh', 'cloudflared', '2026.11.0', 'win32-x64', 'cloudflared.exe'),
  join(homedir(), '.dsh', 'cloudflared', 'cloudflared.exe'),
]
const INVITE_SEP = '@'

function findCloudflared() {
  if (process.env.DSH_SHARE_CLOUDFLARED) return process.env.DSH_SHARE_CLOUDFLARED
  for (const candidate of CF_CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function tunnelAllowedPath(pathname) {
  return pathname === '/dsh-share/api' || pathname.startsWith('/dsh-share/api/')
}

function startTunnel(state, logger) {
  if (state.tunnel?.url) return state.tunnel
  const binary = findCloudflared()
  if (!binary) {
    state.tunnel = { url: null, error: 'cloudflared-not-found', checked: CF_CANDIDATES, cloudflared: { found: false, checked: CF_CANDIDATES } }
    return state.tunnel
  }
  if (!state.httpPort) {
    state.tunnel = { url: null, error: 'http-port-unknown', cloudflared: { found: true, path: binary } }
    return state.tunnel
  }
  const target = `http://127.0.0.1:${state.httpPort}`
  state.tunnelCloudflared = { found: true, path: binary }

  /* 只转发 /dsh-share/api，避免整站 GUI 暴露到公网 */
  const proxy = http.createServer((req, res) => {
    const pathname = String(req.url ?? '/').split('?')[0]
    if (!tunnelAllowedPath(pathname)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('dsh-share: only /dsh-share/api is exposed')
      return
    }
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', async () => {
      try {
        const response = await fetch(target + req.url, {
          method: req.method,
          headers: {
            'content-type': req.headers['content-type'] ?? 'application/json',
            'x-forwarded-for': String(req.headers['cf-connecting-ip'] ?? req.socket?.remoteAddress ?? 'tunnel'),
            ...(req.headers['x-dsh-share-token']
              ? { 'x-dsh-share-token': String(req.headers['x-dsh-share-token']) }
              : {}),
          },
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
        })
        const text = await response.text()
        res.writeHead(response.status, {
          'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(text)
      } catch (error) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'tunnel-proxy-failed', detail: String(error?.message ?? error) }))
      }
    })
  })

  const record = { url: null, error: null, child: null, proxy, startedAt: Date.now(), proxyPort: null, binary }
  state.tunnel = record
  proxy.listen(0, '127.0.0.1', () => {
    record.proxyPort = proxy.address().port
    try { proxy.unref() } catch {}
    const child = spawn(binary, ['tunnel', '--url', `http://127.0.0.1:${record.proxyPort}`, '--no-autoupdate'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    record.child = child
    const scan = (buffer) => {
      const text = String(buffer)
      record.lastLog = ((record.lastLog ?? '') + text).slice(-2000)
      const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)
      if (match && !record.url) {
        record.url = match[0]
        logger?.info?.('dsh-share: 公网隧道就绪 ' + record.url)
      }
    }
    child.stdout?.on('data', scan)
    child.stderr?.on('data', scan)
    child.on('exit', () => {
      record.child = null
      if (record.url) return
      const log = record.lastLog ?? ''
      record.error = /status 429|429 Too Many/.test(log)
        ? 'tunnel-rate-limited（Cloudflare 免费隧道限流，稍后重试，或改用自建隧道/端口映射后直接粘贴 配对码@公网地址）'
        : /failed|error/i.test(log)
          ? 'tunnel-failed: ' + log.split('\n').filter((line) => /fail|error/i.test(line)).slice(-1)[0]?.slice(0, 200)
          : 'tunnel-exited'
    })
  })
  return record
}

function stopTunnel(state) {
  const record = state.tunnel
  if (!record) return
  try {
    record.child?.kill()
  } catch {
    /* 忽略 */
  }
  try {
    record.proxy?.close()
  } catch {
    /* 忽略 */
  }
  state.tunnel = null
}

function inviteString(state) {
  const pair = ensurePairCode(state)
  const url = state.tunnel?.url ?? null
  return { code: pair.code, url, invite: url ? pair.code + INVITE_SEP + url : pair.code, expiresAt: pair.expiresAt }
}

function splitInvite(raw) {
  const text = String(raw ?? '').trim()
  const at = text.indexOf(INVITE_SEP)
  if (at < 0) return { code: normalizeCode(text), url: null }
  const code = normalizeCode(text.slice(0, at))
  let url = text.slice(at + 1).trim()
  if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url
  return { code, url: url || null }
}

/* 可选 relay：任何装了本插件的实例都能当目录服务，把 8 位码映射到隧道地址 */
function registerRelayRoutes(state) {
  return {
    '/relay/publish': (body) => {
      if (!state.relayDir) state.relayDir = new Map()
      const code = normalizeCode(body?.code)
      if (code.length !== 8 || !body?.url) return { status: 400, body: { ok: false, error: 'bad-publish' } }
      state.relayDir.set(code, { url: String(body.url), at: Date.now(), peerId: body?.peerId ?? null })
      return { status: 200, body: { ok: true, code } }
    },
    '/relay/resolve': (query) => {
      const code = normalizeCode(query?.get('code'))
      const hit = state.relayDir?.get(code) ?? null
      if (!hit) return { status: 404, body: { ok: false, error: 'not-found' } }
      return { status: 200, body: { ok: true, code, url: hit.url, at: hit.at } }
    },
  }
}

/* ───────────────────────── 局域网发现 + 配对码 + 邀请 ───────────────────────── */

const LAN_PORT = 48899
const LAN_MULTICAST = '239.255.42.99'
const LAN_TTL_MS = 9_000
const PAIR_TTL_MS = 10 * 60_000


function recordPeer(state, peerId, baseUrl) {
  if (!peerId || !baseUrl) return
  if (peerId === state.identity.peerId) return
  if (!state.peerEndpoints) state.peerEndpoints = new Map()
  const base = String(baseUrl).replace(/\/+$/, '')
  /* 经 relay/代理转进来的请求 remoteAddress 恒为 127.0.0.1，端口却填的是对端自己的，
     这条记录会指向本机自己 —— 留着就会「投递给自己」。直接丢弃，改用对端自报的 bases。 */
  if (isSelfBase(state, base)) {
    state.peerEndpoints.delete(peerId)
    if (state.reach?.get(peerId) && isSelfBase(state, state.reach.get(peerId))) state.reach.delete(peerId)
    return
  }
  state.peerEndpoints.set(peerId, base)
  try {
    noteReach(state, peerId, base)
  } catch {
    /* 忽略 */
  }
}

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

function twinPluginDir(dir) {
  const normalized = dir.replace(/\\/g, '/')
  const marker = '/plugins/dsh-share'
  if (normalized.endsWith(marker)) {
    return normalized.slice(0, -marker.length) + '/node_modules/@local/dsh-share'
  }
  const alt = '/node_modules/@local/dsh-share'
  if (normalized.endsWith(alt)) {
    return normalized.slice(0, -alt.length) + '/plugins/dsh-share'
  }
  return null
}

function cmpVersion(a, b) {
  const pa = String(a ?? '0').replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0)
  const pb = String(b ?? '0').replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d
  }
  return 0
}

/* ───────────────── GitHub 更新源（release + 国内镜像） ───────────────── */

function updateSourceConfig(state) {
  const raw = state.settings?.updateSource
  const base = {
    kind: 'github',
    repo: GITHUB_REPO,
    asset: GITHUB_RELEASE_ASSET,
    mirrors: GITHUB_DOWNLOAD_MIRRORS,
    apiMirrors: GITHUB_API_MIRRORS,
  }
  if (!raw || typeof raw !== 'object') return base
  let repo = String(raw.repo ?? raw.url ?? base.repo).trim() || base.repo
  repo = repo.replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '')
  // 旧版写进 settings 的占位仓库（example/...）不是真实源，回落到内置仓库。
  if (!repo || /^(example|owner|your-name|yourname)\//i.test(repo)) repo = base.repo
  return {
    ...base,
    kind: String(raw.kind ?? base.kind),
    repo,
    asset: String(raw.asset ?? base.asset),
    mirrors: Array.isArray(raw.mirrors) && raw.mirrors.length ? raw.mirrors : base.mirrors,
    apiMirrors: Array.isArray(raw.apiMirrors) && raw.apiMirrors.length ? raw.apiMirrors : base.apiMirrors,
  }
}

function githubDownloadUrls(source, tag) {
  const repo = String(source.repo ?? '').replace(/^https?:\/\/github\.com\//i, '')
  // 固定 tag 能绕开镜像对 /releases/latest/ 的旧包缓存；拿不到 tag 时退回 latest。
  const pin = String(tag ?? '').trim()
  const path = pin
    ? repo + '/releases/download/' + encodeURIComponent(pin) + '/' + source.asset
    : repo + '/releases/latest/download/' + source.asset
  const urls = []
  for (const prefix of source.mirrors) urls.push(String(prefix ?? '') + 'https://github.com/' + path)
  urls.push('https://github.com/' + path)
  return [...new Set(urls)]
}

async function fetchGithubRelease(source, timeoutMs = 8000) {
  const attempts = []
  const repo = String(source.repo ?? '').replace(/^https?:\/\/github\.com\//i, '')
  for (const api of source.apiMirrors) {
    const url = String(api ?? '') + 'repos/' + repo + '/releases/latest'
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-share/' + VERSION },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) {
        attempts.push({ api, status: res.status })
        continue
      }
      const json = await res.json()
      const tag = String(json?.tag_name ?? json?.name ?? '').trim()
      const version = tag.replace(/^v/i, '')
      if (!version) {
        attempts.push({ api, error: 'no-tag' })
        continue
      }
      const assets = Array.isArray(json?.assets) ? json.assets : []
      const hit = assets.find((item) => String(item?.name ?? '') === source.asset) ?? assets[0] ?? null
      return {
        ok: true,
        kind: 'github',
        repo,
        tag,
        version,
        url: String(json?.html_url ?? ''),
        asset: hit ? String(hit?.name ?? '') : null,
        assetUrl: hit ? String(hit?.browser_download_url ?? '') : null,
        publishedAt: json?.published_at ?? null,
        api,
        attempts,
      }
    } catch (error) {
      attempts.push({ api, error: String(error?.cause?.code ?? error?.message ?? error) })
    }
  }
  return { ok: false, kind: 'github', repo, attempts }
}

function installPluginPackage(state, buf, label) {
  const tmpTar = join(SHARE_HOME, 'update', 'incoming-' + (label || 'pkg') + '.tar.gz')
  mkdirSync(dirname(tmpTar), { recursive: true })
  writeFileSync(tmpTar, buf)
  const entries = listTarEntries(tmpTar)
  const unsafe = entries.find((entry) => entry.startsWith('/') || entry.includes('..') || entry.includes(':'))
  if (unsafe) return { ok: false, status: 400, error: 'unsafe-package', stage: 'unpack-staging', detail: unsafe }
  const staging = mkdtempSync(join(SHARE_HOME, 'update', 'stage-'))
  unpackFile(tmpTar, staging)
  let remotePkg = null
  try {
    remotePkg = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8'))
  } catch {
    return { ok: false, status: 400, error: 'bad-package', stage: 'verify' }
  }
  if (!/(^|\/)dsh-share$/.test(String(remotePkg?.name ?? ''))) {
    return { ok: false, status: 400, error: 'not-dsh-share', stage: 'verify', name: String(remotePkg?.name ?? '') }
  }
  const remoteVersion = String(remotePkg?.version ?? '0.0.0')
  if (cmpVersion(remoteVersion, VERSION) <= 0) {
    return { ok: false, status: 409, error: 'not-newer', stage: 'compare', version: remoteVersion, local: VERSION }
  }
  const targets = [PLUGIN_DIR]
  const twin = twinPluginDir(PLUGIN_DIR)
  if (twin && existsSync(twin)) targets.push(twin)
  const applied = []
  for (const target of targets) {
    try {
      runTar(['-xzf', tmpTar, '-C', target])
      // 归档里的 package.json 名字永远是 dsh-share；node_modules 里的 scope 化副本必须保住 @local/ 前缀，
      // 否则 DSH 的 assertPackageOwned 找不到同名 package.json，整个插件在重启后加载失败。
      const wantName = basename(dirname(target)) === '@local' ? '@local/' + basename(target) : basename(target)
      try {
        const pkgPath = join(target, 'package.json')
        const pkgText = readFileSync(pkgPath, 'utf8')
        const fixedText = pkgText.replace(/("name"\s*:\s*)"[^"]*"/, '$1' + JSON.stringify(wantName))
        if (fixedText !== pkgText) writeFileSync(pkgPath, fixedText)
      } catch {}
    } catch (error) {
      return {
        ok: false,
        status: 500,
        error: 'apply-failed',
        stage: 'apply:' + target,
        detail: String(error?.message ?? error).slice(0, 300),
        applied,
      }
    }
  }
  state.restartRequired = { from: VERSION, to: remoteVersion, at: Date.now() }
  return { ok: true, to: remoteVersion, targets: applied, restartRequired: true, source: label }
}

async function pullFromGithub(state, source, opts = {}) {
  const attempts = []
  let tag = String(opts?.tag ?? '').trim()
  if (!tag) {
    const info = await fetchGithubRelease(source, 8000)
    if (info.ok && info.tag) tag = info.tag
    else attempts.push({ stage: 'resolve-tag', error: info.error ?? 'no-tag', detail: info.attempts })
  }
  for (const url of githubDownloadUrls(source, tag)) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': 'dsh-share/' + VERSION },
        redirect: 'follow',
        signal: AbortSignal.timeout(12000),
      })
      if (!res.ok) {
        attempts.push({ url, status: res.status })
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (!buf.length) {
        attempts.push({ url, error: 'empty' })
        continue
      }
      const result = installPluginPackage(state, buf, 'github')
      return { ...result, via: url, tag: tag || null, attempts }
    } catch (error) {
      attempts.push({ url, error: String(error?.cause?.code ?? error?.message ?? error) })
    }
  }
  return {
    ok: false,
    status: 502,
    error: 'download-failed',
    stage: 'download',
    detail: '直连与国内镜像都没拉到 Release 包',
    attempts,
  }
}

function defaultWorkspaceDir(state) {
  return state.workspaceRoot ?? state.defaultWorkspace ?? process.cwd()
}


/* ───────────────── 可达地址表（跨网络也能找到人） ───────────────── */

function reachFile() {
  return join(SHARE_HOME, 'reach.json')
}

function loadReach(state) {
  try {
    const raw = JSON.parse(readFileSync(reachFile(), 'utf8'))
    state.reach = new Map(Object.entries(raw))
  } catch {
    state.reach = new Map()
  }
}

function saveReach(state) {
  try {
    const obj = Object.fromEntries([...state.reach.entries()].slice(-80))
    mkdirSync(SHARE_HOME, { recursive: true })
    writeFileSync(reachFile(), JSON.stringify(obj))
  } catch {
    /* 忽略 */
  }
}

function noteReach(state, peerId, base) {
  if (!peerId || !base) return
  if (!state.reach) state.reach = new Map()
  const value = String(base).replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(value)) return
  if (isSelfBase(state, value)) {
    const old = state.reach.get(peerId)
    if (old && isSelfBase(state, old)) {
      state.reach.delete(peerId)
      saveReach(state)
    }
    return
  }
  if (state.reach.get(peerId) === value) return
  state.reach.set(peerId, value)
  saveReach(state)
}


/* ───────────────── 投递层：多候选 + 重试 + 发件箱 ───────────────── */

function lanIpList() {
  const out = []
  try {
    const nets = networkInterfaces()
    for (const name of Object.keys(nets)) {
      for (const info of nets[name] ?? []) {
        if (info.family === 'IPv4' && !info.internal) out.push(info.address)
      }
    }
  } catch {}
  return out
}

/** 本机对外可被别的机器访问的 base 列表（供对方下载/回调） */
function ownBases(state) {
  const port = state.peerPort ?? null
  const list = []
  if (port) for (const ip of lanIpList()) list.push('http://' + ip + ':' + port)
  const tunnel = state.tunnel?.url
  if (tunnel) list.push(String(tunnel).replace(/\/+$/, ''))
  if (port) list.push('http://127.0.0.1:' + port)
  return [...new Set(list)]
}

function linkOf(state, peerId) {
  if (!state.link) state.link = new Map()
  const key = String(peerId ?? '')
  let entry = state.link.get(key)
  if (!entry) {
    entry = { online: false, base: null, rttMs: null, lastOk: 0, lastErr: null }
    state.link.set(key, entry)
  }
  return entry
}

/* 判断某个 base 是不是本机自己 —— 投递时必须排除，否则会把自己当成对方 */
function isSelfBase(state, base) {
  const value = String(base ?? '').replace(/\/+$/, '').trim().toLowerCase()
  if (!value) return false
  for (const own of ownBases(state)) {
    if (String(own).replace(/\/+$/, '').trim().toLowerCase() === value) return true
  }
  let host = ''
  let port = 0
  try {
    const url = new URL(value)
    host = url.hostname.toLowerCase()
    port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  } catch {
    return false
  }
  const selfPorts = new Set(
    [state.peerPort, state.httpPort]
      .map((item) => Number(item))
      .filter((item) => Number.isFinite(item) && item > 0),
  )
  if (!selfPorts.has(port)) return false
  const locals = new Set(['127.0.0.1', 'localhost', '0.0.0.0', '::1'])
  for (const ip of lanIpList()) locals.add(String(ip).toLowerCase())
  return locals.has(host)
}

/** 清理指向自己的端点记录（历史遗留：经 relay 写入的 127.0.0.1:<自己端口>） */
function sanitizeEndpointRecords(state) {
  let dirty = false
  for (const [peerId, base] of [...(state.peerEndpoints ?? new Map()).entries()]) {
    if (isSelfBase(state, base)) {
      state.peerEndpoints.delete(peerId)
      dirty = true
    }
  }
  for (const [peerId, base] of [...(state.reach ?? new Map()).entries()]) {
    if (isSelfBase(state, base)) {
      state.reach.delete(peerId)
      dirty = true
    }
  }
  for (const member of state.group?.members ?? []) {
    if (!member?.peerId || member.peerId === state.identity?.peerId) continue
    if (member.endpoint && isSelfBase(state, member.endpoint)) {
      member.endpoint = null
      member.peerPort = null
      dirty = true
    }
  }
  if (!dirty) return false
  try {
    savePeers(state)
  } catch {}
  try {
    saveReach(state)
  } catch {}
  if (state.group) {
    try {
      touchGroup(state)
    } catch {}
  }
  return true
}

/** 有序候选：在线/最近成功优先，失败的降权 */
function candidateBases(state, peerId, extra = null) {
  const seen = new Set()
  const list = []
  const push = (base) => {
    if (!base) return
    const value = String(base).replace(/\/+$/, '')
    if (!/^https?:\/\//i.test(value)) return
    const key = value.toLowerCase()
    if (seen.has(key)) return
    if (isSelfBase(state, value)) return
    seen.add(key)
    list.push(value)
  }
  push(extra)
  const lan = state.lanPeers?.get(peerId)
  const lanPort = lan?.peerPort ?? lan?.port
  if (lan?.host && lanPort) push('http://' + lan.host + ':' + lanPort)
  const link = state.link?.get(String(peerId ?? ''))
  if (link?.base) push(link.base)
  push(state.reach?.get(peerId))
  push(state.peerEndpoints?.get(peerId))
  for (const base of peerBases(state)) push(base)
  if (!peerId) {
    for (const member of state.group?.members ?? []) {
      if (member?.peerId === state.identity.peerId) continue
      if (member?.endpoint) push(member.endpoint)
      const lan = state.lanPeers?.get(member?.peerId)
      const lanPort = lan?.peerPort ?? lan?.port
      if (lan?.host && lanPort) push('http://' + lan.host + ':' + lanPort)
    }
  }
  const member = (state.group?.members ?? []).find((m) => m.peerId === peerId)
  push(member?.endpoint)
  const ranked = list.slice()
  if (link?.online && link.base) {
    const idx = ranked.indexOf(link.base)
    if (idx > 0) {
      ranked.splice(idx, 1)
      ranked.unshift(link.base)
    }
  }
  return ranked
}

const OUTBOX_LIMIT = 200
const OUTBOX_TRIES = 10

function outboxFile() {
  return join(SHARE_HOME, 'outbox.json')
}

function loadOutbox(state) {
  try {
    const raw = JSON.parse(readFileSync(outboxFile(), 'utf8'))
    state.outbox = Array.isArray(raw) ? raw : []
  } catch {
    state.outbox = []
  }
}

function saveOutbox(state) {
  try {
    mkdirSync(SHARE_HOME, { recursive: true })
    writeFileSync(outboxFile(), JSON.stringify((state.outbox ?? []).slice(-OUTBOX_LIMIT)))
  } catch {}
}

function queueOutbox(state, item) {
  if (!state.outbox) state.outbox = []
  const id = item.id ?? 'ob-' + randomUUID().slice(0, 8)
  if (state.outbox.some((left) => left.id === id)) return id
  state.outbox.push({
    id,
    kind: item.kind ?? 'post',
    peerId: item.peerId ?? null,
    base: item.base ?? null,
    route: item.route,
    payload: item.payload ?? {},
    createdAt: Date.now(),
    tries: 0,
    nextAt: 0,
    dead: false,
  })
  if (state.outbox.length > OUTBOX_LIMIT) state.outbox = state.outbox.slice(-OUTBOX_LIMIT)
  saveOutbox(state)
  return id
}

function dropOutbox(state, id) {
  state.outbox = (state.outbox ?? []).filter((item) => item.id !== id)
  saveOutbox(state)
}

async function postWithRetry(url, payload, timeoutMs, headers) {
  let last = { ok: false, status: 0, body: { error: 'no-attempt' } }
  for (const wait of [0, 300]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
    last = await postJson(url, payload, timeoutMs, headers)
    if (last.ok) return last
    if (last.status === 400 || last.status === 403 || last.status === 409) return last
  }
  return last
}

/**
 * 统一点对点投递：多候选 → 每个候选重试 → 全失败进发件箱。
 * 返回 { ok, base, attempts, queued, body }
 */
async function deliver(state, options) {
  const { peerId = null, base = null, route, payload = {}, timeoutMs = 4000, kind = 'post', id = null } = options
  if (!route) return { ok: false, error: 'no-route', attempts: [] }
  const headers = peerAuthHeaders(state)
  let candidates = candidateBases(state, peerId, base)
  /* 候选为空通常意味着对方的地址记录过期/被清理过：广播一次重新发现，再试一次 */
  if (peerId && candidates.length === 0) {
    try {
      await announcePeers(state, options.logger)
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 700))
    candidates = candidateBases(state, peerId, base)
  }
  const attempts = []
  if (peerId && candidates.length === 0) {
    attempts.push({ base: null, status: 0, error: 'peer-endpoint-unknown' })
    if (options.queue === false) return { ok: false, queued: false, attempts, error: 'peer-endpoint-unknown' }
    const queuedId = queueOutbox(state, { id, kind, peerId, base, route, payload })
    return { ok: false, queued: true, outboxId: queuedId, attempts, error: 'peer-endpoint-unknown' }
  }
  for (const candidate of candidates) {
    const url = candidate + route
    const result = await postWithRetry(url, payload, timeoutMs, headers)
    attempts.push({ base: candidate, status: result.status, error: result.ok ? null : result.body?.error ?? null })
    if (result.ok) {
      noteReach(state, peerId, candidate)
      if (peerId) {
        try {
          if (state.reach) state.reach.set(peerId, candidate)
          if (!state.peerEndpoints) state.peerEndpoints = new Map()
          state.peerEndpoints.set(peerId, candidate)
          savePeers(state)
          const member = (state.group?.members ?? []).find((item) => item.peerId === peerId)
          if (member && member.endpoint !== candidate) {
            member.endpoint = candidate
            saveGroup(state)
          }
        } catch {}
      }
      const link = linkOf(state, peerId)
      link.online = true
      link.base = candidate
      link.lastOk = Date.now()
      link.lastErr = null
      return { ok: true, base: candidate, attempts, body: result.body }
    }
    const link = linkOf(state, peerId)
    link.lastErr = String(result.body?.error ?? result.status)
    if (result.status === 0) link.online = false
    if (result.status === 400 || result.status === 403 || result.status === 409) {
      return { ok: false, queued: false, permanent: true, attempts, error: String(result.body?.error ?? result.status) }
    }
  }
  if (options.queue === false) return { ok: false, queued: false, attempts, error: attempts.at(-1)?.error ?? 'unreachable' }
  const queuedId = queueOutbox(state, { id, kind, peerId, base, route, payload })
  return { ok: false, queued: true, outboxId: queuedId, attempts, error: attempts.at(-1)?.error ?? 'unreachable' }
}


async function announcePeers(state, logger) {
  if (!state.group) return { sent: 0 }
  const payload = {
    from: {
      ...lanIdentity(state),
      port: state.peerPort ?? null,
      bases: ownBases(state),
    },
    ts: Date.now(),
  }
  let sent = 0
  for (const member of state.group.members ?? []) {
    if (!member?.peerId || member.peerId === state.identity.peerId) continue
    const result = await deliver(state, {
      peerId: member.peerId,
      route: '/dsh-share/api/group/hello',
      payload,
      timeoutMs: 3000,
      kind: 'hello',
      queue: false,
      id: 'hello-' + String(member.peerId).slice(0, 8) + '-' + Date.now().toString(36),
    })
    if (result.ok) sent += 1
  }
  logger?.debug?.('dsh-share: 公告完成 ' + sent + ' 个成员')
  return { sent }
}

function startAnnounce(state, logger) {
  if (state.announceTimer) return
  const tick = () => {
    announcePeers(state, logger).catch(() => {})
  }
  setTimeout(tick, 2500)
  state.announceTimer = setInterval(tick, 60_000)
  if (state.announceTimer?.unref) state.announceTimer.unref()
}

async function flushOutbox(state) {
  if (!state.outbox?.length) return { sent: 0, failed: 0 }
  const headers = peerAuthHeaders(state)
  let sent = 0
  let failed = 0
  const pending = [...state.outbox]
  for (const item of pending) {
    if (item.dead) continue
    if (item.tries >= OUTBOX_TRIES) {
      item.dead = true
      failed += 1
      continue
    }
    if (Date.now() < (item.nextAt ?? 0)) continue
    const candidates = candidateBases(state, item.peerId, item.base)
    let done = false
    for (const candidate of candidates) {
      const result = await postWithRetry(candidate + item.route, item.payload, 5000, headers)
      if (result.ok) {
        noteReach(state, item.peerId, candidate)
        dropOutbox(state, item.id)
        sent += 1
        done = true
        break
      }
    }
    if (!done) {
      item.tries = (item.tries ?? 0) + 1
      item.nextAt = Date.now() + Math.min(60_000, 2000 * Math.pow(2, Math.min(4, item.tries)))
      failed += 1
    }
  }
  saveOutbox(state)
  return { sent, failed }
}

function resolvePeerBase(state, peerId) {
  if (!peerId) return null
  const lan = state.lanPeers?.get(peerId)
  const lanPort = lan?.peerPort ?? lan?.port
  if (lan?.host && lanPort) return 'http://' + lan.host + ':' + lanPort
  const known = state.reach?.get(peerId)
  if (known) return known
  const endpoint = state.peerEndpoints?.get(peerId)
  if (endpoint) return endpoint
  const member = (state.group?.members ?? []).find((m) => m.peerId === peerId)
  if (member?.endpoint) return member.endpoint
  return null
}

function requesterBase(state, req) {
  const addr = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '')
  const body = req.__dshShareBody ?? null
  const port = body?.peerPort ?? body?.port ?? null
  if (!addr || !port) return null
  return 'http://' + addr + ':' + port
}



function touchGroup(state) {
  saveGroup(state)
}

function linkGroupBase(state, baseUrl) {
  if (!baseUrl) return null
  const base = String(baseUrl).replace(/\/+$/, '')
  const me = state.identity.peerId
  const other = (state.group?.members ?? []).find((member) => member?.peerId && member.peerId !== me)
  if (!other) return null
  if (!state.peerEndpoints) state.peerEndpoints = new Map()
  state.peerEndpoints.set(other.peerId, base)
  noteReach(state, other.peerId, base)
  if (!other.endpoint) other.endpoint = base
  return other.peerId
}

function workspaceIdFor(state, root, title) {
  if (!state.wsIndex) state.wsIndex = new Map()
  const wid = 'wid-' + createHash('sha256').update(root).digest('hex').slice(0, 12)
  state.wsIndex.set(wid, { root, title, at: Date.now() })
  try {
    mkdirSync(SHARE_HOME, { recursive: true })
    writeFileSync(join(SHARE_HOME, 'ws-index.json'), JSON.stringify([...state.wsIndex.entries()].slice(-100)))
  } catch {}
  return wid
}

function workspaceOfferPayload(state, options) {
  const { token, title, root, wid, targetPeerId = null } = options
  const packageUrls = ownBases(state)
  return {
    token,
    title,
    wid,
    remoteDir: root,
    path: root,
    packageUrls,
    originUrl: packageUrls[0] ?? null,
    ownerPeerId: state.identity.peerId,
    ownerName: state.identity.name,
    ownerAvatar: state.identity.avatar ?? null,
    targetPeerId: targetPeerId ?? null,
    ts: Date.now(),
  }
}

function peerBases(state) {
  const bases = new Set()
  for (const [peerId, peer] of state.lanPeers ?? new Map()) {
    const port = peer?.peerPort ?? peer?.port
    if (!port || peerId === state.identity.peerId) continue
    bases.add('http://' + peer.host + ':' + port)
  }
  for (const [, base] of state.peerEndpoints ?? new Map()) bases.add(base)
  const seen = new Set()
  const out = []
  for (const base of bases) {
    const key = base.replace(/^https?:\/\//, '').replace(/\/+$/, '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(base)
  }
  return out
}


function saveGroup(state) {
  try {
    mkdirSync(SHARE_HOME, { recursive: true })
    writeFileSync(join(SHARE_HOME, 'group.json'), JSON.stringify(state.group ?? null))
  } catch {}
}

function loadGroup(state) {
  try {
    const raw = JSON.parse(readFileSync(join(SHARE_HOME, 'group.json'), 'utf8'))
    if (raw && typeof raw === 'object' && raw.groupId) return raw
  } catch {}
  return null
}

function setGroup(state, group) {
  state.group = group ?? null
  saveGroup(state)
  return state.group
}

function savePeers(state) {
  try {
    mkdirSync(SHARE_HOME, { recursive: true })
    writeFileSync(join(SHARE_HOME, 'peers.json'), JSON.stringify([...(state.peerEndpoints ?? new Map()).entries()]))
  } catch {}
}

function loadPeers(state) {
  try {
    const raw = JSON.parse(readFileSync(join(SHARE_HOME, 'peers.json'), 'utf8'))
    if (!Array.isArray(raw)) return
    if (!state.peerEndpoints) state.peerEndpoints = new Map()
    for (const [peerId, base] of raw) if (peerId && base) state.peerEndpoints.set(String(peerId), String(base))
  } catch {}
}

function lanIdentity(state) {
  const identity = state.identity
  const profile = state.dshProfile ?? null
  return {
    peerId: identity.peerId,
    uid: identity.uid,
    installedAt: identity.installedAt ?? identity.createdAt ?? null,
    name: identity.name ?? identity.peerId,
    avatar: identity.avatar ?? profile?.avatar ?? null,
    port: state.peerPort ?? state.httpPort ?? null,
    peerPort: state.peerPort ?? null,
    httpPort: state.httpPort ?? null,
  }
}

function lanAlive(state) {
  const now = Date.now()
  return [...(state.lanPeers?.values() ?? [])].filter((peer) => now - peer.lastSeen < LAN_TTL_MS)
}

function localPeersView(state) {
  return scanLocalPeers(state).map((peer) => ({
    peerId: peer.peerId,
    uid: peer.uid ?? null,
    ordinal: peer.ordinal ?? null,
    name: peer.name ?? peer.peerId,
    avatar: peer.avatar ?? null,
    host: peer.host,
    port: peer.port ?? null,
    local: true,
    lastSeen: peer.lastSeen,
  }))
}

function lanPeersView(state) {
  const remote = lanAlive(state).map((peer) => ({
    peerId: peer.peerId,
    uid: peer.uid ?? null,
    ordinal: peer.ordinal ?? null,
    name: peer.name ?? peer.peerId,
    avatar: peer.avatar ?? null,
    host: peer.host,
    port: peer.port ?? null,
    local: false,
    lastSeen: peer.lastSeen,
  }))
  const seen = new Set(remote.map((peer) => peer.peerId))
  const local = localPeersView(state).filter((peer) => !seen.has(peer.peerId))
  return [...local, ...remote]
}

function pairCodeView(state) {
  const pair = state.pairCode
  if (!pair) return null
  if (Date.now() > pair.expiresAt) {
    state.pairCode = null
    return null
  }
  return { code: pair.code, expiresAt: new Date(pair.expiresAt).toISOString() }
}

function ensurePairCode(state) {
  const current = pairCodeView(state)
  if (current) return current
  const pair = { code: randomCode(8), expiresAt: Date.now() + PAIR_TTL_MS }
  state.pairCode = pair
  setTimeout(() => {
    try {
      publishPresence(state)
    } catch {}
  }, 0)
  return { code: pair.code, expiresAt: new Date(pair.expiresAt).toISOString() }
}

function startPresence(state, logger) {
  if (state.lan) return
  let sock
  try {
    sock = createSocket({ type: 'udp4', reuseAddr: true })
  } catch (error) {
    logger?.warn?.('dsh-share: UDP 不可用 ' + String(error?.message ?? error))
    state.lanStats = state.lanStats || { sent: 0, recv: 0, err: 0, last: null, bindPort: null }
    state.lanStats.bindFailReason = String(error?.code ?? error?.message ?? error)
    return
  }
  sock.on('error', () => {})
  sock.on('message', (buf, rinfo) => {
    state.lanStats = state.lanStats || { sent: 0, recv: 0, err: 0, last: null, bindPort: null }
    state.lanStats.recv += 1
    state.lanStats.last = rinfo.address + ':' + rinfo.port
    try {
      handleLanPacket(state, JSON.parse(buf.toString('utf8')), rinfo)
    } catch {
      /* 非法包忽略 */
    }
  })
  const onReady = () => {
    try {
      state.lan.port = sock.address().port
      state.lanStats = state.lanStats || { sent: 0, recv: 0, err: 0, last: null }
      state.lanStats.bindPort = state.lan.port
    } catch {
      state.lan.port = null
    }
    try {
      sock.setBroadcast(true)
    } catch {
      /* 忽略 */
    }
    try {
      sock.addMembership(LAN_MULTICAST)
    } catch {
      /* 组播不可用则退化为广播 */
    }
  }
  sock.on('error', (error) => {
    if (error?.code === 'EADDRINUSE' && !state.lan.fallback) {
      state.lan.fallback = true
      try {
        sock.bind(0, onReady)
      } catch {
        /* 忽略 */
      }
    }
  })
  state.lan = { sock, timer: null, port: null, fallback: false }
  sock.bind(LAN_PORT, onReady)
  const timer = setInterval(() => {
    const packet = Buffer.from(
      JSON.stringify({
        t: 'dsh-share/presence',
        v: 1,
        ...lanIdentity(state),
        port: state.httpPort ?? null,
        recvPort: state.lan?.port ?? null,
        ts: Date.now(),
      }),
    )
    for (const target of [LAN_MULTICAST, '255.255.255.255']) {
      try {
        sock.send(packet, LAN_PORT, target)
        state.lanStats.sent += 1
      } catch (error) {
        state.lanStats.err += 1
        state.lanStats.errMsg = String(error?.message ?? error)
      }
    }
  }, 2000)
  state.lan.timer = timer
  startRendezvous(state, logger)
  logger?.info?.('dsh-share: 局域网发现已开启 (udp ' + LAN_PORT + ')')
}

function stopPresence(state) {
  if (!state.lan) return
  clearInterval(state.lan.timer)
  try {
    state.lan.sock.close()
  } catch {
    /* 忽略 */
  }
  state.lan = null
  state.lanPeers?.clear?.()
}

function handleLanPacket(state, packet, rinfo) {
  if (!packet || typeof packet !== 'object') return
  if (packet.peerId && packet.peerId === state.identity.peerId) return

  if (packet.t === 'dsh-share/presence') {
    if (!state.lanPeers) state.lanPeers = new Map()
  if (!state.reach || state.reach.size === 0) loadReach(state)
  if (!state.outbox) loadOutbox(state)
  loadPeers(state)
  if (!state.group) {
    const restored = loadGroup(state)
    if (restored) {
      state.group = restored
      logger?.info?.('dsh-share: 已恢复协作组 ' + (restored.name ?? restored.groupId))
    }
  }
    const firstSight = !state.lanPeers.has(packet.peerId)
    state.lanPeers.set(packet.peerId, {
      peerId: packet.peerId,
      uid: packet.uid ?? null,
      name: packet.name ?? packet.peerId,
      avatar: packet.avatar ?? null,
      port: packet.port ?? null,
      peerPort: packet.peerPort ?? null,
      host: rinfo.address,
      lastSeen: Date.now(),
    })
    noteReach(state, packet.peerId, (packet.peerPort ?? packet.port) ? 'http://' + rinfo.address + ':' + (packet.peerPort ?? packet.port) : null)
    if (state.outbox?.length && Date.now() - Number(state.outboxFlushAt ?? 0) > 5000) {
      state.outboxFlushAt = Date.now()
      flushOutbox(state).catch(() => {})
    }
    if (firstSight && state.lan?.sock) {
      const reply = Buffer.from(
        JSON.stringify({
          t: 'dsh-share/presence',
          v: 1,
          ...lanIdentity(state),
          port: state.httpPort ?? null,
          recvPort: state.lan?.port ?? null,
          ts: Date.now(),
        }),
      )
      try {
        state.lan.sock.send(reply, packet.recvPort ?? rinfo.port, rinfo.address)
      } catch {
        /* 忽略 */
      }
    }
    return
  }

  if (packet.t === 'dsh-share/pair-probe') {
    const current = pairCodeView(state)
    if (current && normalizeCode(packet.code) === current.code && state.lan?.sock) {
      const reply = Buffer.from(
        JSON.stringify({
          t: 'dsh-share/pair-here',
          v: 1,
          code: current.code,
          ...lanIdentity(state),
          port: state.httpPort ?? null,
        }),
      )
      try {
        state.lan.sock.send(reply, packet.recvPort ?? rinfo.port, rinfo.address)
      } catch {
        /* 忽略 */
      }
    }
    return
  }

  if (packet.t === 'dsh-share/pair-here' && state.pairWaiter) {
    const waiter = state.pairWaiter
    state.pairWaiter = null
    clearTimeout(waiter.timer)
    waiter.resolve({
      peerId: packet.peerId,
      name: packet.name ?? packet.peerId,
      uid: packet.uid ?? null,
      avatar: packet.avatar ?? null,
      host: rinfo.address,
      port: packet.port ?? null,
    })
  }
}

function probePairCode(state, code) {
  return new Promise((resolve) => {
    if (!state.lan?.sock) {
      resolve(null)
      return
    }
    const timer = setTimeout(() => {
      state.pairWaiter = null
      resolve(null)
    }, 2600)
    state.pairWaiter = { resolve, timer }
    const packet = Buffer.from(
      JSON.stringify({ t: 'dsh-share/pair-probe', v: 1, code, peerId: state.identity.peerId, recvPort: state.lan?.port ?? null }),
    )
    for (const target of [LAN_MULTICAST, '255.255.255.255']) {
      try {
        state.lan.sock.send(packet, LAN_PORT, target)
      } catch {
        /* 忽略 */
      }
    }
  })
}

async function postJson(url, payload, timeoutMs = 4000, extraHeaders = null) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
      body: JSON.stringify(payload ?? {}),
      signal: controller.signal,
    })
    const body = await response.json().catch(() => null)
    return { ok: response.ok && body?.ok !== false, status: response.status, body }
  } catch (error) {
    return { ok: false, status: 0, body: { error: String(error?.message ?? error) } }
  } finally {
    clearTimeout(timer)
  }
}

function memberOf(state, role, ordinal) {
  const view = peerView(state)
  return {
    peerId: state.identity.peerId,
    name: view.name,
    avatar: view.avatar ?? null,
    uid: state.identity.uid ?? null,
    installedAt: state.identity.installedAt ?? null,
    ordinal: ordinal ?? state.identity.ordinal ?? null,
    role,
    online: true,
    load: 0,
    trust: role === 'owner' ? 'self' : 'remote',
    dispatchEnabled: false,
  }
}

/** 让「我」在成员表里的 DK 序号稳定为加入顺序（发起方 1，后进 2、3…） */
/**
 * 随机 8 位有极小概率撞号（1e8 空间，生日问题）。
 * 进组时本地自检：非号主一方发现自己与他人 UID 相同就立刻重抽并落盘；
 * 号主那条 uidPinned 记录永不被改，冲突时由对方让号。
 */
function resolveUidCollision(state, logger) {
  const members = Array.isArray(state.group?.members) ? state.group.members : []
  if (members.length < 2) return false
  if (state.identity.uidPinned === true) return false
  const mine = String(state.identity.uid ?? '')
  const dup = members.find(
    (member) =>
      member && member.peerId !== state.identity.peerId && String(member.uid ?? '') === mine && mine !== '',
  )
  if (!dup) return false
  const previous = mine
  let next = mintUid()
  while (next === previous || members.some((member) => String(member?.uid ?? '') === next)) next = mintUid()
  state.identity.uid = next
  state.identity.legacyUids = [...(Array.isArray(state.identity.legacyUids) ? state.identity.legacyUids : []), previous]
  try {
    persistIdentity(state.identity, logger)
  } catch {
    /* 落盘失败不影响内存状态 */
  }
  const self = members.find((member) => member && member.peerId === state.identity.peerId)
  if (self) self.uid = next
  state.uidCollision = { at: new Date().toISOString(), from: previous, to: next, other: dup.peerId ?? null }
  logger?.info?.('dsh-share: UID 撞号，已重抽 ' + previous + ' → ' + next)
  return true
}

function syncSelfOrdinal(state) {
  const members = Array.isArray(state.group?.members) ? state.group.members : []
  if (!members.length) return state.identity.ordinal ?? null
  members.forEach((member, index) => {
    if (member && typeof member === 'object') member.ordinal = index + 1
  })
  const index = members.findIndex((member) => member && member.peerId === state.identity.peerId)
  state.identity.ordinal = index >= 0 ? index + 1 : state.identity.ordinal ?? null
  resolveUidCollision(state, undefined)
  try {
    persistIdentity(state.identity)
  } catch {
    /* 落盘失败不影响内存状态 */
  }
  return state.identity.ordinal
}

function groupWithMembers(state, remote, selfRole) {
  const identity = state.identity
  const self = memberOf(state, selfRole, selfRole === 'owner' ? 1 : 2)
  const other = {
    peerId: remote.peerId,
    name: remote.name ?? remote.peerId,
    avatar: remote.avatar ?? null,
    uid: remote.uid ?? null,
    installedAt: remote.installedAt ?? null,
    ordinal: selfRole === 'owner' ? 2 : 1,
    role: selfRole === 'owner' ? 'member' : 'owner',
    online: true,
    load: 0,
    trust: 'remote',
    dispatchEnabled: false,
  }
  const members = selfRole === 'owner' ? [self, other] : [other, self]
  return {
    groupId: randomUUID(),
    name: (selfRole === 'owner' ? identity.name : other.name) + ' 的协作组',
    groupCode: randomCode(8),
    ownerPeerId: selfRole === 'owner' ? identity.peerId : remote.peerId,
    ownerName: selfRole === 'owner' ? identity.name : other.name,
    createdAt: new Date().toISOString(),
    lockEnabled: true,
    workspace: null,
    members,
    tickets: [],
    via: 'lan',
  }
}

async function pushInvite(state, peer, logger) {
  const payload = {
    from: { ...lanIdentity(state), port: state.peerPort ?? state.httpPort ?? null },
    groupName: state.identity.name + ' 的协作组',
    ts: Date.now(),
  }
  const result = await deliver(state, {
    peerId: peer?.peerId ?? null,
    base: peer?.base ? String(peer.base).replace(/\/+$/, '') : null,
    route: '/dsh-share/api/invite/incoming',
    payload,
    timeoutMs: 4000,
    kind: 'invite',
    id: 'inv-' + String(peer?.peerId ?? 'x').slice(0, 8) + '-' + Date.now().toString(36),
  })
  logger?.info?.(
    'dsh-share: 邀请 ' + (peer?.name ?? peer?.peerId ?? '?') + ' -> ' + JSON.stringify({ ok: result.ok, base: result.base, queued: Boolean(result.queued) }),
  )
  return { ok: Boolean(result.ok), queued: Boolean(result.queued), base: result.base ?? null, attempts: result.attempts ?? [] }
}

/* ───────────────────────── HTTP 路由 ───────────────────────── */

async function readNodeJson(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 4_000_000) {
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

function sendJson(res, body, status = 200) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function registerHttp(ctx, state, logger) {
  const webServer = ctx.get('webServer') ?? ctx.webServer
  if (!webServer) {
    logger?.info?.('dsh-share: 无 webServer（非 Web 运行），仅工具可用')
    return
  }
  if (!state.inbox) state.inbox = []
  if (!state.lanPeers) state.lanPeers = new Map()

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://local')
    const route = url.pathname.slice('/dsh-share/api'.length) || '/'
    const hostHeader = String(req.headers.host ?? '')
    const portMatch = hostHeader.match(/:(\d+)$/)
    if (portMatch) state.httpPort = Number(portMatch[1])
    const method = req.method ?? 'GET'

    try {
      if (route === '/health' && method === 'GET') {
        return sendJson(res, { ok: true, version: VERSION })
      }

      if (route === '/handshake' && method === 'GET') {
        if (!isTrustedLocal(req)) return sendJson(res, { ok: false, error: 'unauthorized' }, 403)
        return sendJson(res, { ok: true, token: state.secret })
      }

      if (!authorizeRequest(state, req, route, url)) {
        logger?.warn?.('dsh-share: 拒绝未授权请求 ' + route + ' from ' + String(req.socket?.remoteAddress ?? '?'))
        return sendJson(res, { ok: false, error: 'unauthorized' }, 403)
      }

      if (route === '/status' && method === 'GET') {
        sendJson(res, statusPayload(state))
        return
      }

      if (route === '/client-hello' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        if (body?.port) state.httpPort = Number(body.port)
        state.client = {
          loaded: true,
          at: new Date().toISOString(),
          stage: body?.stage ?? null,
          userAgent: String(body?.userAgent ?? '').slice(0, 200),
        }
        sendJson(res, { ok: true })
        return
      }

      if (route === '/account/refresh' && method === 'GET') {
        const profile = await syncDshProfile(ctx, state, logger, true)
        sendJson(res, { ok: true, profile, peer: peerView(state) })
        return
      }

      if (route === '/settings' && method === 'GET') {
        sendJson(res, { ok: true, settings: state.settings })
        return
      }

      if (route === '/settings' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        state.settings = { ...state.settings, ...(body ?? {}) }
        saveSettings(state.settings, logger)
        sendJson(res, { ok: true, settings: state.settings })
        return
      }

      if (route === '/uid/relay' && method === 'POST') {
        const body = await readNodeJson(req)
        const relayUrl = typeof body?.relayUrl === 'string' ? body.relayUrl.trim() : ''
        state.settings = { ...state.settings, relayUrl: relayUrl || null }
        saveSettings(state.settings, logger)
        state.identity.uidSeq = null
        state.uidSeqTriedAt = 0
        const seq = await allocateGlobalSeq(state, logger)
        sendJson(res, { ok: Boolean(seq), seq: seq ?? null, uid: state.identity.uid, relayUrl: state.settings.relayUrl ?? null })
        return
      }
      if (route === '/uid/sync' && method === 'POST') {
        state.identity.uidSeq = null
        state.uidSeqTriedAt = 0
        const seq = await allocateGlobalSeq(state, logger)
        sendJson(res, { ok: Boolean(seq), seq: seq ?? null, uid: state.identity.uid })
        return
      }
      if (route === '/uid/info' && method === 'POST') {
        await allocateGlobalSeq(state, logger)
        sendJson(res, {
          ok: true,
          uid: state.identity.uid,
          uidSeq: state.identity.uidSeq ?? null,
          legacyUids: state.identity.legacyUids ?? null,
          collision: state.uidCollision ?? null,
          peerId: state.identity.peerId,
          fingerprint: state.identity.fingerprint,
          installedAt: state.identity.installedAt ?? null,
          name: peerView(state).name,
          ordinal: state.identity.ordinal ?? null,
          version: VERSION,
        })
        return
      }

      if (route === '/account/probe' && method === 'POST') {
        dshProfileCache = { at: 0, value: null }
        await syncDshProfile(ctx, state, logger, true)
        const report = await probeDshAccount(ctx)
        sendJson(res, {
          ok: true,
          report,
          cache: { available: dshProfileCache.available === true, error: dshProfileCache.error ?? null },
          identity: {
            name: state.identity.name,
            nameSource: state.identity.nameSource,
            dshName: state.identity.dshName ?? null,
            uid: state.identity.uid ?? null,
            installedAt: state.identity.installedAt ?? null,
          },
        })
        return
      }

      if (route === '/profile' && method === 'POST') {
        const body = await readNodeJson(req)
        if (body === null) return sendJson(res, { ok: false, error: 'bad-json' }, 400)
        const next = { ...state.identity }
        if (body?.useDsh === true) {
          next.nameSource = 'dsh'
          state.identity = next
          persistIdentity(next, logger)
          await syncDshProfile(ctx, state, logger, true)
          return sendJson(res, { ok: true, peer: peerView(state), account: state.accountProbe ?? null })
        }
        if (typeof body?.name === 'string') {
          const name = body.name.trim().slice(0, 32)
          if (!name) return sendJson(res, { ok: false, error: 'empty-name' }, 400)
          next.name = name
          next.nameSource = 'user'
        }
        if (body?.avatar === null || typeof body?.avatar === 'string') {
          const raw = typeof body.avatar === 'string' ? body.avatar.trim() : ''
          if (!raw) {
            next.avatar = null
          } else if (/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(raw)) {
            if (raw.length > MAX_AVATAR_CHARS) return sendJson(res, { ok: false, error: 'avatar-too-large' }, 413)
            next.avatar = raw
          } else if (/^https?:\/\//i.test(raw)) {
            next.avatar = raw
          } else {
            return sendJson(res, { ok: false, error: 'bad-avatar' }, 400)
          }
        }
        state.identity = next
        persistIdentity(next, logger)
        sendJson(res, { ok: true, peer: peerView(state) })
        return
      }

      /* ---- 局域网发现 ---- */
      if (route === '/presence' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        if (body?.on === false) stopPresence(state)
        else startPresence(state, logger)
        sendJson(res, { ok: true, on: Boolean(state.lan), peers: lanPeersView(state) })
        return
      }

      if (route === '/peers' && method === 'GET') {
        sendJson(res, { ok: true, peers: lanPeersView(state), inbox: state.inbox, pair: pairCodeView(state), stats: state.lanStats ?? null })
        return
      }

      /* ---- 邀请 ---- */
      if (route === '/invite' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const peerId = String(body?.peerId ?? '')
        const live = lanAlive(state).find((item) => item.peerId === peerId) ?? null
        const base = resolvePeerBase(state, peerId)
        if (!base) return sendJson(res, { ok: false, error: 'peer-offline（没有可达地址，先让对方发起邀请或用配对码）' }, 404)
        const peer = { ...(live ?? { peerId, name: peerId }), base }
        const result = await pushInvite(state, peer, logger)
        sendJson(res, result.ok ? { ok: true, sentTo: peer.name } : { ok: false, error: result.body?.error ?? 'invite-failed' }, result.ok ? 200 : 502)
        return
      }

      if (route === '/invite/incoming' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const from = body?.from ?? null
        const remoteHost = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '')
        if (!from?.peerId) return sendJson(res, { ok: false, error: 'bad-invite' }, 400)
        const invite = {
          id: randomUUID(),
          from: { peerId: from.peerId, name: from.name ?? from.peerId, uid: from.uid ?? null, avatar: from.avatar ?? null, host: remoteHost || (from.host ?? null), port: from.port ?? null },
          groupName: body?.groupName ?? null,
          ts: Date.now(),
          state: 'pending',
        }
        state.inbox.push(invite)
        sendJson(res, { ok: true, id: invite.id })
        return
      }

      if (route === '/inbox' && method === 'GET') {
        sendJson(res, { ok: true, inbox: state.inbox })
        return
      }

      if (route === '/invite/reply' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const invite = state.inbox.find((item) => item.id === body?.id)
        if (!invite) return sendJson(res, { ok: false, error: 'invite-not-found' }, 404)
        invite.state = body?.accept === true ? 'accepted' : 'declined'
        if (body?.accept !== true) {
          sendJson(res, { ok: true, inbox: state.inbox })
          return
        }
        const group = groupWithMembers(state, invite.from, 'member')
        setGroup(state, group)
        const callback = invite.from.port ? `http://${invite.from.host}:${invite.from.port}/dsh-share/api/invite/ack` : null
        if (callback) {
          await postJson(callback, { group, from: lanIdentity(state) }, 4000, peerAuthHeaders(state))
        }
        sendJson(res, { ok: true, group, inbox: state.inbox })
        return
      }

      if (route === '/invite/ack' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        if (body?.group?.groupId) {
          setGroup(state, { ...body.group, via: 'lan' })
        }
        sendJson(res, { ok: true })
        return
      }

      /* ---- 配对码 ---- */
      if (route === '/pair/code' && method === 'POST') {
        startPresence(state, logger)
        sendJson(res, { ok: true, pair: ensurePairCode(state) })
        return
      }

      if (route === '/pair/diagnose' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const parsed = splitInvite(body?.invite ?? body?.code ?? '')
        const code = parsed.code
        const steps = []
        const mine = pairCodeView(state)

        steps.push({
          id: 'self',
          title: '本机服务',
          ok: Boolean(state.httpPort || state.lanPort),
          detail:
            'HTTP ' + (state.httpPort ?? '未监听') +
            ' · LAN ' + (state.lanPort ?? '未监听') +
            ' · v' + VERSION +
            ' · ' + (state.group ? '已在协作组（成员 ' + (state.group.members?.length ?? 0) + '）' : '未入组'),
        })

        const own = mine?.code ?? null
        const lengthOk = code.length === 8
        let codeOk = lengthOk
        let codeDetail = ''
        if (!code) codeDetail = '没有输入配对码'
        else if (own && code === own) {
          codeOk = false
          codeDetail = '这是你自己面板上的码（' + own + '），要输在对方账号的面板里；或者让对方把他的码发给你'
        } else if (!lengthOk) codeDetail = '解析出 "' + code + '"，长度 ' + code.length + '，需要 8 位字母数字'
        else codeDetail = '解析出 ' + code + (parsed.url ? ' · 目标地址 ' + parsed.url : ' · 只有码、没有地址（跨网络必须带 @地址）')
        steps.push({ id: 'code', title: '配对码解析', ok: codeOk, detail: codeDetail })

        const localPeers = scanLocalPeers(state)
        steps.push({
          id: 'presence',
          title: '同机会合目录',
          ok: true,
          detail:
            rendezvousDir() + ' · 15 秒内记录 ' + localPeers.length + ' 个' +
            (localPeers.length
              ? '：' + localPeers.map((p) => (p.name ?? p.peerId) + '@' + p.port + (p.pairCode ? '(码 ' + p.pairCode + ')' : '(无码)')).join('，')
              : '（同机只有一个 DSH 在跑时为空，属正常）'),
        })

        const lanPeers = lanAlive(state)
        steps.push({
          id: 'lan',
          title: '局域网广播',
          ok: Boolean(state.lan) && lanPeers.length > 0,
          detail: state.lan
            ? '监听 ' + (state.lanPort ?? '?') + ' · 存活 peer ' + lanPeers.length +
              (lanPeers.length ? '：' + lanPeers.map((p) => (p.name ?? p.host) + ' ' + p.host + ':' + p.port).join('，') : '')
            : '未启动（同一网段自动发现需要它；不同机器只能走「配对码@地址」）',
        })

        const hostForDns = (() => {
          try {
            return parsed.url ? new URL(parsed.url).hostname : null
          } catch {
            return null
          }
        })()
        if (hostForDns) {
          let dnsInfo = null
          try {
            const { lookup } = await import('node:dns/promises')
            const rows = await lookup(hostForDns, { all: true })
            dnsInfo = rows.map((r) => r.address).join(', ')
          } catch (error) {
            dnsInfo = null
            steps.push({
              id: 'dns',
              title: '域名解析',
              ok: false,
              detail:
                hostForDns + ' 解析失败（' + String(error?.code ?? error?.message ?? error) + '）。本机 DNS 可能被污染，换 DNS 或改用 配对码@http://IP:端口',
            })
          }
          if (dnsInfo) steps.push({ id: 'dns', title: '域名解析', ok: true, detail: hostForDns + ' → ' + dnsInfo })
        }

        const targets = []
        if (parsed.url) {
          const normalized = String(parsed.url).replace(/\/+$/, '').replace(/^([A-Za-z]+):/, (m, scheme) => scheme.toLowerCase() + ':')
          targets.push({ url: normalized, via: 'invite 地址' })
        }
        for (const p of localPeers) if (p.port) targets.push({ url: 'http://127.0.0.1:' + p.port, via: '同机 ' + (p.name ?? p.peerId) })
        for (const p of lanPeers) if (p.port) targets.push({ url: 'http://' + p.host + ':' + p.port, via: '局域网 ' + (p.name ?? p.host) })
        const seen = new Set()
        const uniqueTargets = targets.filter((t) => (seen.has(t.url) ? false : (seen.add(t.url), true)))

        const probes = []
        for (const target of uniqueTargets.slice(0, 6)) {
          const started = Date.now()
          try {
            const res = await fetch(target.url + '/dsh-share/api/status', {
              headers: peerAuthHeaders(state),
              signal: AbortSignal.timeout(2500),
            })
            const peerStatus = await res.json().catch(() => null)
            const peerCode = peerStatus?.pair?.code ?? null
            const httpHint = res.ok
              ? null
              : res.status === 530 || res.status === 1033
                ? 'HTTP 530 · 对端隧道已离线（cloudflared 没在跑，或临时域名已失效）'
                : res.status === 502 || res.status === 522
                  ? 'HTTP ' + res.status + ' · 隧道在但源站没应答（DSH 没开或端口变了）'
                  : res.status === 404
                    ? 'HTTP 404 · 地址对但没有该接口（对方插件版本太旧？）'
                    : 'HTTP ' + res.status + ' · 非 200'
            probes.push({
              url: target.url,
              via: target.via,
              ok: res.ok,
              status: res.status,
              ms: Date.now() - started,
              peerName: peerStatus?.peer?.name ?? null,
              peerVersion: peerStatus?.version ?? null,
              peerCode,
              codeMatch: peerCode && code ? peerCode === code : null,
              error: httpHint,
            })
          } catch (error) {
            probes.push({
              url: target.url,
              via: target.via,
              ok: false,
              ms: Date.now() - started,
              error:
                String(error?.name ?? 'fetch-failed') +
                (error?.cause?.code ? '(' + error.cause.code + ')' : error?.cause?.message ? '(' + error.cause.message + ')' : ''),
            })
          }
        }

        steps.push({
          id: 'reach',
          title: '对端可达性',
          ok: probes.some((p) => p.ok),
          detail:
            probes.length === 0
              ? '没有可探测目标：同网段请双方都打开面板；跨网络请让对方生成「配对码@地址」整串再粘贴'
              : probes.map((p) => p.url + ' → ' + (p.ok ? '通(' + p.ms + 'ms, v' + (p.peerVersion ?? '?') + ')' : '不通:' + p.error)).join('；'),
          probes,
        })

        const matched = probes.find((p) => p.codeMatch === true)
        const reachable = probes.filter((p) => p.ok)
        steps.push({
          id: 'code-remote',
          title: '远端配对码比对',
          ok: Boolean(matched),
          detail: matched
            ? '对方当前码与输入一致，点「加入」即可'
            : reachable.length
              ? '可达但码不匹配：' + reachable.map((p) => p.url + ' 当前码 ' + (p.peerCode ?? '（对方没点「配对码连接」，没有生成码）')).join('；')
              : '没有可达目标，无法比对',
        })

        const firstFail = steps.find((step) => !step.ok)
        sendJson(res, {
          ok: true,
          code,
          steps,
          conclusion: firstFail ? firstFail.title + ' ✗ ' + firstFail.detail : '各项正常，可以加入',
        })
        return
      }

      if ((route === '/pair/join' || route === '/group/join') && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const parsed = splitInvite(body?.invite ?? body?.code)
        const code = parsed.code
        if (code.length !== 8) {
          return sendJson(res, { ok: false, error: 'bad-code', stage: 'parse', hint: '配对码需要 8 位字母数字；跨网络请粘贴完整的「配对码@地址」整串' }, 400)
        }
        if (parsed.url) {
          const direct = await postJson(parsed.url.replace(/\/+$/, '') + '/dsh-share/api/pair/redeem', { code, from: lanIdentity(state) }, 8000)
          if (direct.ok && direct.body?.group) {
            setGroup(state, { ...direct.body.group, via: 'tunnel' })
            syncSelfOrdinal(state)
            recordPeer(state, direct.body.group?.ownerPeerId, parsed.url)
            linkGroupBase(state, parsed.url)
            startAnnounce(state, logger)
            announcePeers(state, logger).catch(() => {})
            return sendJson(res, { ok: true, group: state.group, via: 'tunnel' })
          }
          return sendJson(res, { ok: false, error: direct.body?.error ?? 'pair-failed', target: parsed.url }, 502)
        }
        startPresence(state, logger)
        publishPresence(state)
        // 先找同一台机器上的另一个 DSH 实例（会合文件里带配对码）
        const localHit = scanLocalPeers(state).find(
          (item) => item.pairCode && normalizeCode(item.pairCode) === code && item.port,
        )
        if (localHit?.port) {
          const localRes = await postJson('http://127.0.0.1:' + localHit.port + '/dsh-share/api/pair/redeem', { code, from: lanIdentity(state) }, 6000)
          if (localRes.ok && localRes.body?.group) {
            setGroup(state, { ...localRes.body.group, via: 'local' })
            syncSelfOrdinal(state)
            linkGroupBase(state, 'http://127.0.0.1:' + localHit.port)
            startAnnounce(state, logger)
            announcePeers(state, logger).catch(() => {})
            return sendJson(res, { ok: true, group: state.group, via: 'local' })
          }
          if (localRes.body?.error && localRes.body.error !== 'code-mismatch') {
            return sendJson(res, { ok: false, error: localRes.body.error, target: '127.0.0.1:' + localHit.port }, 502)
          }
          if (localRes.body?.error === 'code-mismatch') {
            return sendJson(res, { ok: false, error: 'pair-code-expired', hint: '对方的配对码已刷新或过期，让对方重新生成后立即输入' }, 410)
          }
        }
        const peer = await probePairCode(state, code)
        const candidates = peer?.port ? [peer] : lanAlive(state)
        for (const item of candidates) {
          if (!item?.port) continue
          const result = await postJson('http://' + item.host + ':' + item.port + '/dsh-share/api/pair/redeem', { code, from: lanIdentity(state) })
          if (result.ok && result.body?.group) {
            setGroup(state, { ...result.body.group, via: 'pair' })
            syncSelfOrdinal(state)
            linkGroupBase(state, 'http://' + item.host + ':' + item.port)
            startAnnounce(state, logger)
            announcePeers(state, logger).catch(() => {})
            return sendJson(res, { ok: true, group: state.group })
          }
        }
        const relay = state.settings?.relayUrl ?? process.env.DSH_SHARE_RELAY ?? null
        if (relay) {
          try {
            const resolved = await fetch(relay.replace(/\/+$/, '') + '/dsh-share/api/relay/resolve?code=' + code)
            const info = await resolved.json().catch(() => null)
            if (info?.ok && info.url) {
              const viaRelay = await postJson(info.url.replace(/\/+$/, '') + '/dsh-share/api/pair/redeem', { code, from: lanIdentity(state) }, 8000)
              if (viaRelay.ok && viaRelay.body?.group) {
                setGroup(state, { ...viaRelay.body.group, via: 'relay' })
                return sendJson(res, { ok: true, group: state.group, via: 'relay' })
              }
            }
          } catch {
            /* relay 不可用则回落到提示 */
          }
        }
        sendJson(res, { ok: false, error: 'pair-peer-not-found', hint: '同网段：双方都打开面板；跨网络：让对方生成「跨网络邀请串」（配对码@公网地址）后整串粘贴' }, 404)
        return
      }

      if (route === '/pair/redeem' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const current = pairCodeView(state)
        const code = normalizeCode(body?.code)
        if (!current || current.code !== code) return sendJson(res, { ok: false, error: 'code-mismatch' }, 403)
        const from = body?.from ?? null
        if (!from?.peerId) return sendJson(res, { ok: false, error: 'bad-redeem' }, 400)
        if (state.group && state.group.members.length >= 2) return sendJson(res, { ok: true, group: state.group })
        const group = groupWithMembers(state, from, 'owner')
        group.secret = state.group?.secret ?? state.secret
        setGroup(state, group)
        state.pairCode = null
        syncSelfOrdinal(state)
        const fromPort = from.peerPort ?? from.port
        if (fromPort) {
          const fromBase = 'http://' + String(req.socket.remoteAddress ?? '127.0.0.1').replace(/^::ffff:/, '') + ':' + fromPort
          if (!isSelfBase(state, fromBase)) {
            recordPeer(state, from.peerId, fromBase)
            noteReach(state, from.peerId, fromBase)
            if (!state.peerEndpoints) state.peerEndpoints = new Map()
            state.peerEndpoints.set(from.peerId, fromBase)
            const member = (group.members ?? []).find((m) => m.peerId === from.peerId)
            if (member) member.endpoint = fromBase
          }
        }
        sendJson(res, { ok: true, group })
        return
      }

      /* ---- 组成员公告（端口/地址自愈） ---- */
      if (route === '/group/hello' && method === 'POST') {
        // 端点可能变化，处理完统一落盘
        setImmediate(() => touchGroup(state))
        const body = (await readNodeJson(req)) ?? {}
        const from = body?.from ?? {}
        const port = from.port ?? from.peerPort ?? null
        const addr = String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
        if (from.peerId && port && addr) {
          const base = 'http://' + addr + ':' + port
          const member = (state.group?.members ?? []).find((item) => item.peerId === from.peerId)
          if (isSelfBase(state, base)) {
            /* 经 relay/代理进来的 hello：源地址是本机，端口却是对端的 —— 记下来就会自己投给自己 */
            if (member && member.endpoint && isSelfBase(state, member.endpoint)) {
              member.endpoint = null
              member.peerPort = null
            }
          } else {
            recordPeer(state, from.peerId, base)
            noteReach(state, from.peerId, base)
            if (member) {
              member.peerPort = port
              member.endpoint = base
            }
          }
          if (member) member.lastSeen = Date.now()
        }
        if (Array.isArray(from.bases)) {
          for (const base of from.bases) noteReach(state, from.peerId, base)
        }
        return sendJson(res, { ok: true })
      }

      /* ---- 组 ---- */
      if (route === '/group' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        if (state.group) return sendJson(res, { ok: false, error: 'group-already-exists' }, 409)
        const group = createGroup(state, body)
        setGroup(state, group)
        syncSelfOrdinal(state)
        ensurePairCode(state)
        publishPresence(state)
        startPresence(state, logger)
        startAnnounce(state, logger)
        announcePeers(state, logger).catch(() => {})
        sendJson(res, { ok: true, group })
        return
      }

      if ((route === '/workspace/share' || route === '/workspace/broadcast') && method === 'POST') {
        if (!state.group) return sendJson(res, { ok: false, error: 'no-group' }, 409)
        const body = (await readNodeJson(req)) ?? {}
        const root = resolve(String(body?.path ?? defaultWorkspaceDir(state)))
        if (!existsSync(root)) return sendJson(res, { ok: false, error: 'path-not-found', path: root }, 400)
        const known = findSharedEntry(state, root)
        if (known && !sharedEntryOwned(known)) {
          return sendJson(
            res,
            {
              ok: false,
              error: 'not-workspace-owner',
              message: '「' + (known.title ?? root) + '」是对方邀请你加入的共享工作区，只有发起邀请的人才能再次分享',
            },
            403,
          )
        }
        const title = resolveSharedWorkspaceTitle(state, root, body?.title)
        const token = workspaceToken(state)
        packWorkspace(root, token)
        const wid = workspaceIdFor(state, root, title)
        const members = (state.group?.members ?? []).filter(
          (member) => member?.peerId && member.peerId !== state.identity.peerId,
        )
        const offers = []
        for (const member of members) {
          const payload = workspaceOfferPayload(state, { token, title, root, wid, targetPeerId: member.peerId })
          const result = await deliver(state, {
            peerId: member.peerId,
            route: '/dsh-share/api/workspace/offer',
            payload,
            timeoutMs: 8000,
            kind: 'workspace',
            id: 'ws-' + wid + '-' + String(member.peerId).slice(0, 8),
          })
          offers.push({
            peerId: member.peerId,
            name: member.name ?? null,
            base: result.base ?? null,
            ok: Boolean(result.ok),
            queued: Boolean(result.queued),
            attempts: result.attempts ?? [],
          })
        }
        const bases = offers.map((offer) => offer.base).filter(Boolean)
        state.sharedWorkspaces = (state.sharedWorkspaces ?? []).filter((entry) => entry.path !== root)
        const entry = {
          id: randomUUID(),
          path: root,
          title,
          sharedBy: 'self',
          at: Date.now(),
          offered: offers.length,
          delivered: offers.filter((offer) => offer.ok).length,
        }
        state.sharedWorkspaces.push(entry)
        state.group.workspace = { path: root, title }
        let createdId = null
        try {
          const registry = ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry
          const list = registry?.list ? registry.list() : []
          const existing = Array.isArray(list) ? list.find((item) => item?.path === root) : null
          if (!existing && registry && typeof registry.create === 'function') {
            const ws = await registry.create(root, sharedWorkspaceTitle(title))
            createdId = ws?.id ?? null
          } else if (existing) {
            createdId = existing.id ?? null
          }
        } catch (error) {
          logger?.debug?.('dsh-share: 本地工作区登记失败 ' + String(error?.message ?? error))
        }
        return sendJson(res, {
          ok: offers.some((offer) => offer.ok),
          workspaceId: createdId,
          shared: entry,
          offers,
          workspaces: state.sharedWorkspaces,
          peerCount: bases.length,
        })
      }

      if (route === '/workspace/decline' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const before = (state.inbox ?? []).length
        state.inbox = (state.inbox ?? []).filter((entry) => !(entry.id === body?.id && entry.kind === 'workspace'))
        return sendJson(res, { ok: state.inbox.length !== before })
      }

      /* 整理重复的共享工作区：同一来源（origin.wid）只保留一条，多余的在侧栏里也删掉 */
      if (route === '/workspace/prune' && method === 'POST') {
        const seen = new Map()
        const keep = []
        const drop = []
        for (const entry of state.sharedWorkspaces ?? []) {
          const key = entry?.origin?.wid
            ? 'wid:' + String(entry.origin.wid)
            : 'path:' + String(entry?.path ?? entry?.dir ?? entry?.id ?? '')
          if (seen.has(key)) {
            drop.push(entry)
            continue
          }
          seen.set(key, entry)
          keep.push(entry)
        }
        state.sharedWorkspaces = keep
        let deleted = 0
        const registry = ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry
        for (const entry of drop) {
          if (entry?.workspaceId && typeof registry?.delete === 'function') {
            try {
              await registry.delete(entry.workspaceId)
              deleted += 1
            } catch {}
          }
        }
        return sendJson(res, { ok: true, removed: drop.length, deleted, workspaces: keep })
      }

      /* ---- 共享工作区 ---- */
      /* ---- 任务派发 ---- */
      if (route === '/task/send' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        try {
          const result = await dispatchTask(state, body, logger)
          return sendJson(res, { ok: true, task: result })
        } catch (error) {
          return sendJson(res, { ok: false, error: String(error?.message ?? error) }, 502)
        }
      }

      if (route === '/task/receive' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        if (!body?.id || !body?.body) return sendJson(res, { ok: false, error: 'bad-task' }, 400)
        pushInbox(state, {
          id: body.id,
          kind: 'task',
          title: body.title ?? '协作任务',
          body: String(body.body).slice(0, 200000),
          from: body.from ?? null,
          at: body.from?.at ?? Date.now(),
        })
        return sendJson(res, { ok: true, id: body.id })
      }

      if (route === '/task/accept' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const item = (state.inbox ?? []).find((entry) => entry.id === body?.id && entry.kind === 'task')
        if (!item) return sendJson(res, { ok: false, error: 'task-not-found' }, 404)
        const file = saveTaskFile(state, item, body?.dir)
        state.inbox = (state.inbox ?? []).filter((entry) => entry.id !== item.id)
        if (!state.tasks) state.tasks = []
        state.tasks.push({ id: item.id, title: item.title, file, at: Date.now(), from: item.from ?? null })
        return sendJson(res, {
          ok: true,
          file,
          title: item.title,
          prompt: '请阅读 ' + file + ' 并按其内容执行（发起人：' + (item.from?.name ?? '对方') + '）',
        })
      }

      if (route === '/task/decline' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const before = (state.inbox ?? []).length
        state.inbox = (state.inbox ?? []).filter((entry) => !(entry.id === body?.id && entry.kind === 'task'))
        return sendJson(res, { ok: state.inbox.length !== before })
      }

      if (route === '/workspace/send' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const root = resolve(String(body?.path ?? ''))
        if (!existsSync(root)) return sendJson(res, { ok: false, error: 'path-not-found', path: root }, 400)
        const known = findSharedEntry(state, root)
        if (known && !sharedEntryOwned(known)) {
          return sendJson(
            res,
            {
              ok: false,
              error: 'not-workspace-owner',
              message: '「' + (known.title ?? root) + '」是对方邀请你加入的共享工作区，只有发起邀请的人才能再次分享',
            },
            403,
          )
        }
        const title = resolveSharedWorkspaceTitle(state, root, body?.title)
        const token = workspaceToken(state)
        packWorkspace(root, token)
        const wid = workspaceIdFor(state, root, title)
        const payload = workspaceOfferPayload(state, { token, title, root, wid, targetPeerId: body?.peerId ?? null })
        const result = await deliver(state, {
          peerId: body?.peerId ?? null,
          base: body?.url ? String(body.url).replace(/\/+$/, '') : null,
          route: '/dsh-share/api/workspace/offer',
          payload,
          timeoutMs: 8000,
          kind: 'workspace',
          id: 'ws-' + wid + '-' + String(body?.peerId ?? 'any').slice(0, 8),
        })
        state.sharedWorkspaces = (state.sharedWorkspaces ?? []).filter((entry) => entry.path !== root)
        const sharedEntry = {
          id: randomUUID(),
          path: root,
          title,
          sharedBy: 'self',
          at: Date.now(),
          offered: 1,
          delivered: result.ok ? 1 : 0,
          peerId: body?.peerId ?? null,
        }
        state.sharedWorkspaces.push(sharedEntry)
        try {
          startSync(state, sharedEntry, logger)
        } catch {
          /* 同步启动失败不影响共享本身 */
        }
        if (state.group) state.group.workspace = { path: root, title }
        let createdId = null
        try {
          const registry = ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry
          const list = registry?.list ? registry.list() : []
          const existing = Array.isArray(list) ? list.find((item) => item?.path === root) : null
          if (!existing && registry && typeof registry.create === 'function') {
            const ws = await registry.create(root, sharedWorkspaceTitle(title))
            createdId = ws?.id ?? null
          } else if (existing) {
            createdId = existing.id ?? null
          }
        } catch (error) {
          logger?.debug?.('dsh-share: 本地工作区登记失败 ' + String(error?.message ?? error))
        }
        return sendJson(
          res,
          {
            ok: Boolean(result.ok),
            queued: Boolean(result.queued),
            base: result.base ?? null,
            attempts: result.attempts ?? [],
            error: result.ok ? null : (result.error ?? null),
            title,
            wid,
            workspaceId: createdId,
            shared: sharedEntry,
            workspaces: state.sharedWorkspaces,
          },
          result.ok ? 200 : 202,
        )
      }

      if (route === '/workspace/offer' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const ownerPeerId = String(body?.ownerPeerId ?? '').trim()
        const target = String(body?.targetPeerId ?? '').trim()
        if (target && target !== state.identity.peerId) {
          return sendJson(res, { ok: false, error: 'not-for-me', target }, 403)
        }
        if (ownerPeerId && ownerPeerId === state.identity.peerId) {
          return sendJson(res, { ok: false, error: 'self-offer' }, 409)
        }
        const id = 'ws-' + (String(body?.wid ?? '').slice(-8) || randomUUID().slice(0, 8))
        const wid = body?.wid ? String(body.wid) : null
        if (wid) {
          state.inbox = (state.inbox ?? []).filter(
            (entry) =>
              !(
                entry.kind === 'workspace' &&
                String(entry.wid ?? '') === wid &&
                String(entry.from?.peerId ?? '') === ownerPeerId
              ),
          )
        }
        const packageUrls = Array.isArray(body?.packageUrls) ? body.packageUrls.filter(Boolean).map(String) : []
        if (body?.originUrl) packageUrls.push(String(body.originUrl))
        pushInbox(state, {
          id,
          kind: 'workspace',
          from: {
            peerId: ownerPeerId || null,
            name: body?.ownerName ?? '对方',
            avatar: body?.ownerAvatar ?? null,
          },
          title: body?.title ?? '共享工作区',
          token: body?.token ?? null,
          wid,
          remoteDir: body?.remoteDir ?? body?.path ?? null,
          packageUrls: [...new Set(packageUrls)],
          originUrl: body?.originUrl ?? packageUrls[0] ?? null,
          at: Date.now(),
        })
        return sendJson(res, { ok: true, id })
      }

      if (route === '/workspace/accept' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const item = (state.inbox ?? []).find((entry) => entry.id === body?.id && entry.kind === 'workspace')
        if (!item) return sendJson(res, { ok: false, error: 'offer-not-found' }, 404)
        const urls = [...new Set([...(item.packageUrls ?? []), item.originUrl].filter(Boolean).map(String))]
        if (!item.token || urls.length === 0) return sendJson(res, { ok: false, error: 'offer-incomplete' }, 400)
        const prior = (state.sharedWorkspaces ?? []).find(
          (entry) =>
            entry?.origin &&
            item.wid &&
            String(entry.origin.wid ?? '') === String(item.wid) &&
            String(entry.origin.peerId ?? '') === String(item.from?.peerId ?? ''),
        )
        if (prior && prior.dir && existsSync(prior.dir)) {
          state.inbox = (state.inbox ?? []).filter(
            (left) => !(left.kind === 'workspace' && left.wid && String(left.wid) === String(item.wid)),
          )
          return sendJson(res, {
            ok: true,
            reused: true,
            workspace: prior,
            dir: prior.dir,
            title: prior.title,
            message: '「' + (prior.title ?? '共享工作区') + '」已经在你的侧栏里了，没有重复创建',
          })
        }
        const attempts = []
        let buf = null
        for (const base of urls) {
          const target =
            base.replace(/\/+$/, '') + '/dsh-share/api/workspace/package?token=' + encodeURIComponent(item.token)
          for (const wait of [0, 400]) {
            if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
            try {
              const tarRes = await fetch(target)
              if (tarRes.ok) {
                buf = Buffer.from(await tarRes.arrayBuffer())
                break
              }
              attempts.push({ base, status: tarRes.status })
            } catch (error) {
              attempts.push({ base, status: 0, error: String(error?.message ?? error) })
            }
          }
          if (buf) break
        }
        if (!buf) return sendJson(res, { ok: false, error: 'download-failed', attempts }, 502)
        const tmp = join(SHARE_HOME, 'ws', 'in-' + item.token + '.tar.gz')
        mkdirSync(dirname(tmp), { recursive: true })
        writeFileSync(tmp, buf)
        const dir = importWorkspace(state, tmp, item.title)
        const origin = {
          ...(item.from ?? {}),
          wid: item.wid ?? null,
          remoteDir: item.remoteDir ?? null,
        }
        const entry = await registerSharedWorkspace(ctx, state, dir, item.title, origin)
        try {
          startSync(state, entry, logger)
        } catch {
          /* 同步启动失败不影响接收 */
        }
        state.inbox = (state.inbox ?? []).filter((left) => left.id !== item.id)
        return sendJson(res, { ok: true, workspace: entry, attempts })
      }


      if (route === '/sync/manifest' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const wid = String(body?.wid ?? '')
        const entry = (state.sharedWorkspaces ?? []).find(
          (item) => syncWidOf(item) === wid || String(item?.origin?.wid ?? '') === wid,
        )
        if (!entry) return sendJson(res, { ok: false, error: 'workspace-unknown', wid }, 404)
        syncEnsure(state, entry)
        const manifest = syncManifest(state, entry)
        const remote = Array.isArray(body?.files) ? body.files : []
        const need = syncDiff(manifest?.files ?? [], remote).map((item) => item.path)
        return sendJson(res, {
          ok: true,
          version: VERSION,
          wid,
          files: (manifest?.files ?? []).map(({ path, size, mtimeMs, sha1 }) => ({ path, size, mtimeMs, sha1 })),
          need,
          interval: syncIntervalOf(state, entry),
        })
      }

      if (route === '/sync/blob' && method === 'GET') {
        const wid = String(url.searchParams.get('wid') ?? '')
        const rel = String(url.searchParams.get('path') ?? '')
        const entry = (state.sharedWorkspaces ?? []).find(
          (item) => syncWidOf(item) === wid || String(item?.origin?.wid ?? '') === wid,
        )
        if (!entry) return sendJson(res, { ok: false, error: 'workspace-unknown' }, 404)
        const target = syncInside(syncRootOf(entry), rel)
        if (!target) return sendJson(res, { ok: false, error: 'path-escape' }, 403)
        if (!existsSync(target)) return sendJson(res, { ok: false, error: 'not-found' }, 404)
        let st
        try {
          st = statSync(target)
        } catch {
          return sendJson(res, { ok: false, error: 'unreadable' }, 500)
        }
        if (!st.isFile()) return sendJson(res, { ok: false, error: 'not-file' }, 400)
        if (st.size > SYNC_FILE_HARD_MAX) return sendJson(res, { ok: false, error: 'too-large' }, 413)
        const bytes = readFileSync(target)
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.length),
          'x-file-mtime': String(Math.floor(st.mtimeMs)),
          'cache-control': 'no-store',
        })
        res.end(bytes)
        return
      }

      if (route === '/sync/settings' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const wid = String(body?.wid ?? '')
        const entry = (state.sharedWorkspaces ?? []).find((item) => syncWidOf(item) === wid)
        if (!entry) return sendJson(res, { ok: false, error: 'workspace-unknown' }, 404)
        syncEnsure(state, entry)
        const interval = Number(body?.interval)
        if (Number.isFinite(interval) && interval > 0) {
          entry.sync.interval = Math.min(3600, Math.max(5, Math.round(interval)))
        }
        if (typeof body?.enabled === 'boolean') entry.sync.enabled = body.enabled
        if (entry.sync.enabled) startSync(state, entry, logger)
        else stopSync(state, entry)
        persistSync(state)
        return sendJson(res, { ok: true, sync: syncView(state, entry) })
      }

      if (route === '/sync/tick' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const wid = String(body?.wid ?? '')
        const targets = wid
          ? (state.sharedWorkspaces ?? []).filter((item) => syncWidOf(item) === wid)
          : state.sharedWorkspaces ?? []
        const results = []
        for (const item of targets) {
          try {
            results.push({ wid: syncWidOf(item), ...(await syncTickWorkspace(state, item, logger)) })
          } catch (error) {
            results.push({ wid: syncWidOf(item), ok: false, error: String(error?.message ?? error) })
          }
        }
        return sendJson(res, { ok: true, results })
      }

      if (route === '/sync/state' && method === 'GET') {
        const wid = String(url.searchParams.get('wid') ?? '')
        const entries = wid
          ? (state.sharedWorkspaces ?? []).filter((item) => syncWidOf(item) === wid)
          : state.sharedWorkspaces ?? []
        return sendJson(res, {
          ok: true,
          version: VERSION,
          defaults: state.syncDefaults ?? { interval: 30 },
          workspaces: entries.map((item) => ({
            wid: syncWidOf(item),
            title: item.title ?? null,
            root: syncRootOf(item),
            ownerPeerId: item.ownerPeerId ?? null,
            sync: syncView(state, item),
          })),
        })
      }


      if (route === '/sync/sessions' && method === 'GET') {
        const wid = String(url.searchParams.get('wid') ?? '')
        const wantRemote = url.searchParams.get('remote') === '1'
        const root = syncFindSharedRoot(state, wid)
        if (!root) return sendJson(res, { ok: false, error: 'workspace-unknown' }, 404)
        if (!existsSync(root)) return sendJson(res, { ok: false, error: 'path-missing' }, 404)
        const myName = peerView(state).name ?? state.identity.peerId.slice(0, 8)
        const sessions = syncListWorkspaceSessions(state, root).map(({ path, ...rest }) => ({
          ...rest,
          peerId: state.identity.peerId,
          peerName: myName,
          local: true,
        }))
        const errors = []
        if (wantRemote) {
          for (const peerId of syncPeersOf(state, { wid })) {
            const json = await syncFetchPeerJson(
              state,
              peerId,
              '/sync/sessions?wid=' + encodeURIComponent(wid),
              logger,
            )
            if (!json?.ok) {
              errors.push({ peerId, error: json?.error ?? 'unreachable' })
              continue
            }
            const label = json.name ?? peerId.slice(0, 8)
            for (const item of json.sessions ?? []) {
              sessions.push({ ...item, peerId, peerName: label, local: false })
            }
          }
          sessions.sort((a, b) => Number(b.lastTime ?? 0) - Number(a.lastTime ?? 0))
        }
        return sendJson(res, {
          ok: true,
          wid,
          root,
          name: myName,
          sessions,
          errors,
        })
      }

      if (route === '/sync/session' && method === 'GET') {
        const wid = String(url.searchParams.get('wid') ?? '')
        const sid = String(url.searchParams.get('sid') ?? '')
        const peer = String(url.searchParams.get('peer') ?? '')
        if (peer && peer !== state.identity.peerId) {
          const json = await syncFetchPeerJson(
            state,
            peer,
            '/sync/session?wid=' + encodeURIComponent(wid) + '&sid=' + encodeURIComponent(sid),
            logger,
          )
          if (!json?.ok) return sendJson(res, { ok: false, error: json?.error ?? 'unreachable' }, 502)
          return sendJson(res, { ...json, remote: true, peerId: peer })
        }
        const root = syncFindSharedRoot(state, wid)
        if (!root) return sendJson(res, { ok: false, error: 'workspace-unknown' }, 404)
        const sessions = syncListWorkspaceSessions(state, root)
        const meta = sessions.find((item) => item.id === sid || item.id === 'session-' + sid)
        if (!meta) return sendJson(res, { ok: false, error: 'session-unknown' }, 404)
        const events = syncReadSessionFile(meta.path) ?? []
        return sendJson(res, {
          ok: true,
          wid,
          session: { ...meta, path: undefined },
          messages: syncSessionMessages(events),
        })
      }

      if (route === '/sync/handoff' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const wid = String(body?.wid ?? '')
        const sid = String(body?.sid ?? '')
        const root = syncFindSharedRoot(state, wid)
        if (!root) return sendJson(res, { ok: false, error: 'workspace-unknown' }, 404)
        if (!existsSync(root)) return sendJson(res, { ok: false, error: 'path-missing' }, 404)
        const peer = String(body?.peer ?? '')
        let meta
        let messages
        let peerLabel = null
        if (peer && peer !== state.identity.peerId) {
          const json = await syncFetchPeerJson(
            state,
            peer,
            '/sync/session?wid=' + encodeURIComponent(wid) + '&sid=' + encodeURIComponent(sid),
            logger,
          )
          if (!json?.ok) return sendJson(res, { ok: false, error: json?.error ?? 'unreachable' }, 502)
          meta = json.session ?? { id: sid }
          messages = json.messages ?? []
          peerLabel = json.session?.peerName ?? peer.slice(0, 8)
        } else {
          const sessions = syncListWorkspaceSessions(state, root)
          const local = sessions.find((item) => item.id === sid || item.id === 'session-' + sid)
          if (!local) return sendJson(res, { ok: false, error: 'session-unknown' }, 404)
          const events = syncReadSessionFile(local.path) ?? []
          meta = local
          messages = syncSessionMessages(events)
        }
        if (messages.length === 0) return sendJson(res, { ok: false, error: 'session-empty' }, 400)
        const entry = (state.sharedWorkspaces ?? []).find((item) => syncWidOf(item) === wid)
        const markdown = syncHandoffMarkdown({
          title: entry?.title ?? null,
          wid,
          root,
          session: meta,
          messages,
          peer: peerLabel ?? entry?.origin?.name ?? entry?.origin?.peerId ?? null,
        })
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
        const shortId = String(meta.id).replace(/^session-/, '').slice(0, 8)
        const file = join(root, 'handoff-' + shortId + '-' + stamp + '.md')
        try {
          writeFileSync(file, markdown, 'utf8')
        } catch (error) {
          return sendJson(res, { ok: false, error: String(error?.message ?? error) }, 500)
        }
        try {
          if (state.syncCache) state.syncCache.delete(root)
        } catch {
          /* 忽略 */
        }
        return sendJson(res, {
          ok: true,
          path: file,
          relative: relative(root, file),
          bytes: Buffer.byteLength(markdown, 'utf8'),
          messages: messages.length,
        })
      }

      if (route === '/workspace/package' && method === 'GET') {
        const token = url.searchParams.get('token')
        const known = state.wsTokens?.get(token)
        if (!known || Date.now() - Number(known.at ?? 0) > 60 * 60_000) {
          return sendJson(res, { ok: false, error: 'bad-token' }, 403)
        }
        const file = join(SHARE_HOME, 'ws', token + '.tar.gz')
        if (!existsSync(file)) return sendJson(res, { ok: false, error: 'package-missing' }, 404)
        const bytes = readFileSync(file)
        res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(bytes.length), 'cache-control': 'no-store' })
        res.end(bytes)
        return
      }

      if (route === '/plugin/export' && method === 'GET') {
        const out = join(SHARE_HOME, 'update', 'plugin-' + VERSION + '.tar.gz')
        mkdirSync(dirname(out), { recursive: true })
        runTar([
          '-czf', out,
          '--exclude=node_modules', '--exclude=.tmp-*', '--exclude=patch-*.mjs',
          '--exclude=test-*.mjs', '--exclude=*.log', '--exclude=.dsh-share',
          '-C', PLUGIN_DIR, '.',
        ])
        const bytes = readFileSync(out)
        res.writeHead(200, {
          'content-type': 'application/gzip',
          'content-length': String(bytes.length),
          'cache-control': 'no-store',
        })
        res.end(bytes)
        return
      }

      if (route === '/update/check' && (method === 'GET' || method === 'POST')) {
        const peers = []
        for (const base of peerBases(state)) {
          try {
            const probe = await fetch(base + '/dsh-share/api/status', {
              headers: peerAuthHeaders(state),
              signal: AbortSignal.timeout(2000),
            })
            const info = await probe.json().catch(() => null)
            peers.push({ base, ok: Boolean(probe.ok), name: info?.peer?.name ?? null, version: info?.version ?? null })
          } catch (error) {
            peers.push({ base, ok: false, error: String(error?.cause?.code ?? error?.message ?? error) })
          }
        }
        const newest = peers.filter((peer) => peer.ok).sort((a, b) => cmpVersion(b.version, a.version))[0] ?? null
        const source = updateSourceConfig(state)
        const release = await fetchGithubRelease(source)
        return sendJson(res, {
          ok: true,
          version: VERSION,
          peers,
          newest,
          source,
          release,
          github: state.settings?.updateSource ?? null,
        })
      }

      if (route === '/update/source' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        state.settings = state.settings ?? {}
        const next = { kind: String(body?.kind ?? 'github') }
        if (body?.repo ?? body?.url) next.repo = String(body?.repo ?? body?.url)
        if (body?.asset) next.asset = String(body?.asset)
        if (Array.isArray(body?.mirrors)) next.mirrors = body.mirrors.map((item) => String(item ?? ''))
        if (Array.isArray(body?.apiMirrors)) next.apiMirrors = body.apiMirrors.map((item) => String(item ?? ''))
        state.settings.updateSource = next
        saveSettings(state.settings)
        return sendJson(res, { ok: true, source: state.settings.updateSource, effective: updateSourceConfig(state) })
      }

      if (route === '/update/diagnose' && req.method === 'GET') {
        const writable = (() => {
          try {
            const probe = join(PLUGIN_DIR, '.write-probe-' + Date.now())
            writeFileSync(probe, 'ok')
            unlinkSync(probe)
            return true
          } catch (error) {
            return String(error?.message ?? error)
          }
        })()
        const tarProbe = (() => {
          try {
            const out = spawnSync('tar', ['--version'], { windowsHide: true, encoding: 'utf8' })
            return out.status === 0 ? String(out.stdout || out.stderr || '').trim().split('\n')[0] : 'exit=' + out.status
          } catch (error) {
            return String(error?.message ?? error)
          }
        })()
        const probes = []
        for (const base of peerBases(state)) {
          try {
            const r = await fetch(base + '/dsh-share/api/plugin/export?head=1', {
              headers: peerAuthHeaders(state),
              signal: AbortSignal.timeout(2500),
            })
            probes.push({ base, status: r.status, ok: r.ok })
          } catch (error) {
            probes.push({ base, ok: false, error: String(error?.cause?.code ?? error?.message ?? error) })
          }
        }
        return sendJson(res, {
          ok: true,
          version: VERSION,
          pluginDir: PLUGIN_DIR,
          twin: twinPluginDir(PLUGIN_DIR),
          writable,
          tar: tarProbe,
          exportProbe: probes,
        })
      }

      if (route === '/update/pull' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const base = String(body?.base ?? '').replace(/\/+$/, '')
        const source = updateSourceConfig(state)
        const wantGithub = body?.source === 'github' || body?.source === 'release' || (!base && source.kind === 'github')
        if (wantGithub) {
          const result = await pullFromGithub(state, source, { tag: body?.tag })
          const status = Number(result.status ?? (result.ok ? 200 : 502))
          return sendJson(res, result, status)
        }
        if (!base) return sendJson(res, { ok: false, error: 'no-base' }, 400)
        const known = new Set(peerBases(state).map((item) => String(item).replace(/\/+$/, '')))
        if (state.update?.source?.url) known.add(String(state.update.source.url).replace(/\/+$/, ''))
        if (!known.has(base)) return sendJson(res, { ok: false, error: 'unknown-base', detail: '只接受已入组或已配置来源的地址' }, 403)
        let stage = 'start'
        try {
          stage = 'download'
          const download = await fetch(base + '/dsh-share/api/plugin/export', {
            headers: peerAuthHeaders(state),
            signal: AbortSignal.timeout(30000),
          })
          if (!download.ok) {
            const hint = download.status === 404
              ? '对端插件版本太旧，没有 /plugin/export 接口；先让对方手动装一次新版'
              : '对端拒绝导出插件包'
            return sendJson(res, { ok: false, error: 'download-failed', stage, status: download.status, detail: hint }, 502)
          }
          const buf = Buffer.from(await download.arrayBuffer())
          stage = 'write-tar'
          const tmpTar = join(SHARE_HOME, 'update', 'incoming.tar.gz')
          mkdirSync(dirname(tmpTar), { recursive: true })
          writeFileSync(tmpTar, buf)
          stage = 'unpack-staging'
          const entries = listTarEntries(tmpTar)
          const unsafe = entries.find((name) => name.startsWith('/') || name.includes('..') || name.includes(':'))
          if (unsafe) return sendJson(res, { ok: false, error: 'unsafe-package', stage, detail: unsafe }, 400)
          const staging = mkdtempSync(join(SHARE_HOME, 'update', 'stage-'))
          unpackFile(tmpTar, staging)
          const remotePkg = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8'))
          if (!/(^|\/)dsh-share$/.test(String(remotePkg?.name ?? ''))) {
            return sendJson(res, { ok: false, error: 'not-dsh-share', stage, name: String(remotePkg?.name ?? '') }, 400)
          }
          const remoteVersion = String(remotePkg?.version ?? '0.0.0')
          stage = 'compare'
          if (cmpVersion(remoteVersion, VERSION) <= 0) {
            return sendJson(res, { ok: false, error: 'not-newer', stage, version: remoteVersion, local: VERSION }, 409)
          }
          stage = 'apply'
          const targets = [PLUGIN_DIR]
          const twin = twinPluginDir(PLUGIN_DIR)
          if (twin && existsSync(twin)) targets.push(twin)
          const applied = []
          for (const target of targets) {
            try {
              runTar(['-xzf', tmpTar, '-C', target])
              applied.push(target)
            } catch (error) {
              return sendJson(
                res,
                {
                  ok: false,
                  error: 'apply-failed',
                  stage: 'apply:' + target,
                  detail: String(error?.message ?? error).slice(0, 300),
                  applied,
                },
                500,
              )
            }
          }
          state.restartRequired = { from: VERSION, to: remoteVersion, at: Date.now() }
          return sendJson(res, { ok: true, to: remoteVersion, targets: applied, restartRequired: true })
        } catch (error) {
          return sendJson(
            res,
            { ok: false, error: String(error?.message ?? error), stage, detail: String(error?.stack ?? '').split('\n')[1] ?? '' },
            500,
          )
        }
      }

      /* ---- M4：租约独占 ---- */
      if (route === '/lease' && method === 'GET') {
        return sendJson(res, { ok: true, lease: leaseView(state) })
      }

      if (route === '/lease/claim' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const result = claimLease(state, body)
        if (result.ok) await broadcastLease(state, logger)
        return sendJson(res, result)
      }

      if (route === '/lease/release' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const result = releaseLease(state, body)
        if (result.ok) await broadcastLease(state, logger)
        return sendJson(res, result)
      }

      if (route === '/lease/heartbeat' && method === 'POST') {
        const live = leaseLive(state)
        if (!live) return sendJson(res, { ok: false, error: 'no-lease' }, 404)
        if (live.holderPeerId !== state.identity.peerId) return sendJson(res, { ok: false, error: 'not-holder' }, 409)
        live.expiresAt = Date.now() + LEASE_DEFAULT_TTL
        return sendJson(res, { ok: true, lease: leaseView(state) })
      }

      if (route === '/lease/update' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const incoming = body?.lease ?? null
        const own = leaseLive(state)
        const weHold = own && own.holderPeerId === state.identity.peerId
        if (!incoming?.holderPeerId) {
          if (!weHold) state.lease = null
        } else if (!own || !weHold) {
          if (incoming.holderPeerId === state.identity.peerId) state.lease = null
          else
            state.lease = {
              workspaceId: incoming.workspaceId ?? 'default',
              dir: incoming.dir ?? null,
              holderPeerId: incoming.holderPeerId,
              holderName: incoming.holderName,
              since: incoming.since ?? Date.now(),
              expiresAt: incoming.expiresAt ?? Date.now() + LEASE_DEFAULT_TTL,
              own: false,
            }
        }
        return sendJson(res, { ok: true, lease: leaseView(state) })
      }

      /* ---- M4：文件同步 ---- */
      if (route === '/files/list' && method === 'GET') {
        const dir = url.searchParams.get('dir')
        if (!dir || !existsSync(dir)) return sendJson(res, { ok: false, error: 'dir-not-found' }, 404)
        allowDirIfLocal(state, req, dir)
        if (!sharedDirAllowed(state, dir)) return sendJson(res, { ok: false, error: 'dir-not-shared' }, 403)
        return sendJson(res, { ok: true, dir, files: listWorkspaceFiles(dir, state) })
      }

      if (route === '/files/get' && method === 'GET') {
        const dir = url.searchParams.get('dir')
        const rel = url.searchParams.get('rel')
        allowDirIfLocal(state, req, dir)
        if (!sharedDirAllowed(state, dir)) return sendJson(res, { ok: false, error: 'dir-not-shared' }, 403)
        const target = dir ? safeJoin(dir, rel) : null
        if (!target || !existsSync(target)) return sendJson(res, { ok: false, error: 'not-found' }, 404)
        const bytes = readFileSync(target)
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length), 'cache-control': 'no-store' })
        res.end(bytes)
        return
      }

      if (route === '/files/put' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        allowDirIfLocal(state, req, body?.dir)
        if (!sharedDirAllowed(state, body?.dir)) return sendJson(res, { ok: false, error: 'dir-not-shared' }, 403)
        const target = body?.dir ? safeJoin(body.dir, body.rel) : null
        if (!target) return sendJson(res, { ok: false, error: 'unsafe-path' }, 400)
        const lease = leaseLive(state)
        if (lease && lease.holderPeerId !== state.identity.peerId && lease.holderPeerId !== body?.fromPeerId) {
          return sendJson(res, { ok: false, error: 'lease-held-by-other', holder: lease.holderName }, 409)
        }
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, Buffer.from(String(body?.content ?? ''), 'base64'))
        if (body?.mtime) {
          try {
            const when = new Date(Number(body.mtime))
            utimesSync(target, when, when)
          } catch {}
        }
        const author = rememberAuthor(state, body.dir, body.rel, body?.fromPeerId, body?.author ?? null)
        return sendJson(res, { ok: true, rel: body.rel, size: statSync(target).size, author: authorView(state, author) })
      }

      if (route === '/authors' && method === 'GET') {
        const dir = url.searchParams.get('dir')
        if (!dir || !existsSync(dir)) return sendJson(res, { ok: false, error: 'dir-not-found' }, 404)
        allowDirIfLocal(state, req, dir)
        if (!sharedDirAllowed(state, dir)) return sendJson(res, { ok: false, error: 'dir-not-shared' }, 403)
        const authors = loadAuthors(dir)
        const view = {}
        for (const [rel, item] of Object.entries(authors)) view[rel] = authorView(state, item)
        return sendJson(res, { ok: true, dir, authors: view })
      }

      if (route === '/sync/run' && method === 'POST') {
        const body = (await readNodeJson(req)) ?? {}
        const dir = state.lease?.dir ?? body?.dir ?? state.workspaceRoot ?? null
        if (!dir || !existsSync(dir)) return sendJson(res, { ok: false, error: 'dir-not-found' }, 404)
        if (!sharedDirAllowed(state, dir)) return sendJson(res, { ok: false, error: 'dir-not-shared' }, 403)
        const bases = [...new Set(peerBases(state).map((base) => String(base).replace(/\/+$/, '')))]
        if (body?.url) {
          const extra = String(body.url).replace(/\/+$/, '')
          if (!bases.includes(extra)) bases.push(extra)
        }
        if (!bases.length) return sendJson(res, { ok: false, error: 'no-peers' }, 404)
        const results = []
        for (const base of bases) {
          try {
            results.push(await syncWithPeer(state, base, dir, logger))
          } catch (error) {
            results.push({ peer: base, ok: false, error: String(error?.message ?? error) })
          }
        }
        return sendJson(res, { ok: true, dir, results })
      }

      /* ---- 跨网络隧道 ---- */
      if (route === '/tunnel' && method === 'GET') {
        sendJson(res, {
          ok: true,
          url: state.tunnel?.url ?? null,
          error: state.tunnel?.error ?? null,
          checked: state.tunnel?.checked ?? null,
          binary: Boolean(findCloudflared()),
        })
        return
      }

      if (route === '/tunnel/start' && method === 'POST') {
        const record = startTunnel(state, logger)
        if (record.url) return sendJson(res, { ok: true, url: record.url, invite: inviteString(state) })
        const deadline = Date.now() + 20_000
        while (Date.now() < deadline && !state.tunnel?.url && !state.tunnel?.error) {
          await new Promise((done) => setTimeout(done, 400))
        }
        if (state.tunnel?.url) return sendJson(res, { ok: true, url: state.tunnel.url, invite: inviteString(state) })
        return sendJson(res, { ok: false, error: state.tunnel?.error ?? 'tunnel-timeout', checked: state.tunnel?.checked ?? null }, 502)
      }

      if (route === '/tunnel/stop' && method === 'POST') {
        stopTunnel(state)
        sendJson(res, { ok: true })
        return
      }

      if (route === '/pair/invite-string' && method === 'POST') {
        startTunnel(state, logger)
        const deadline = Date.now() + 20_000
        while (Date.now() < deadline && !state.tunnel?.url && !state.tunnel?.error) {
          await new Promise((done) => setTimeout(done, 400))
        }
        const invite = inviteString(state)
        const relay = state.settings?.relayUrl ?? null
        if (invite.url && relay) {
          await postJson(relay.replace(/\/+$/, '') + '/dsh-share/api/relay/publish', { code: invite.code, url: invite.url, peerId: state.identity.peerId })
        }
        const ok = Boolean(invite.url)
        const suggestions = ok
          ? []
          : [
              '确认这台机器上装了 cloudflared（DSH 自带目录或 PATH）',
              '只想局域网连：让对方填 8 位配对码，或点「同一网络连接」',
              '已有公网地址：手动输入 配对码@https://你的域名 也能配对',
            ]
        sendJson(res, {
          ok,
          ...invite,
          tunnelError: state.tunnel?.error ?? null,
          tunnelChecked: state.tunnel?.checked ?? null,
          cloudflared: state.tunnel?.cloudflared ?? state.tunnelCloudflared ?? null,
          suggestions,
        })
        return
      }

      /* ---- 可选 relay 目录 ---- */
      if (route === '/relay/publish' && method === 'POST') {
        const result = registerRelayRoutes(state)['/relay/publish']((await readNodeJson(req)) ?? {})
        sendJson(res, result.body, result.status)
        return
      }

      if (route === '/relay/resolve' && method === 'GET') {
        const result = registerRelayRoutes(state)['/relay/resolve'](url.searchParams)
        sendJson(res, result.body, result.status)
        return
      }

      sendJson(res, { ok: false, error: 'not-found', route, method }, 404)
    } catch (error) {
      logger?.warn?.('dsh-share: 路由异常 ' + String(error?.message ?? error))
      sendJson(res, { ok: false, error: 'internal', detail: String(error?.message ?? error) }, 500)
    }
  }

  const dispose = webServer.register({ kind: 'prefix', path: '/dsh-share/api', handler })
  startPeerServer(state, logger, handler)
  ctx.effect(() => () => {
    try {
      dispose()
    } catch {
      /* 忽略 */
    }
    stopPresence(state)
    try {
      state.peerServer?.close()
    } catch {
      /* 忽略 */
    }
  })
}


/* ───────────────── 独立协作监听（跨机器真实可达） ───────────────── */

const PEER_PORT_DEFAULT = 48900
const PEER_PORT_TRIES = 100

function startPeerServer(state, logger, handler) {
  const tryBind = (port, left) => {
    const server = http.createServer((req, res) => {
      req.__dshSharePeer = true
      try {
        handler(req, res).catch(() => {
          try {
            res.destroy()
          } catch {
            /* 忽略 */
          }
        })
      } catch {
        try {
          res.destroy()
        } catch {
          /* 忽略 */
        }
      }
    })
    server.on('error', (error) => {
      if (left > 0 && (error?.code === 'EADDRINUSE' || error?.code === 'EACCES')) {
        try {
          server.close()
        } catch {}
        tryBind(port + 1, left - 1)
        return
      }
      state.peerPortError = String(error?.code ?? error?.message ?? error)
      logger?.warn?.('dsh-share: 协作端口不可用 ' + state.peerPortError)
    })
    server.listen(port, '0.0.0.0', () => {
      state.peerServer = server
      state.peerPort = port
      state.peerPortError = null
      logger?.info?.('dsh-share: 协作端口 ' + port + ' 已在 0.0.0.0 开启')
      try {
        if (sanitizeEndpointRecords(state)) logger?.info?.('dsh-share: 已清理指向本机的过期端点记录')
      } catch {
        /* 忽略 */
      }
      try {
        publishPresence(state)
      } catch {
        /* 忽略 */
      }
      try {
        migrateSyncState(state)
        const sharedCount = (state.sharedWorkspaces ?? []).length
        for (const sharedEntry of state.sharedWorkspaces ?? []) startSync(state, sharedEntry, logger)
        if (sharedCount) logger?.info?.('dsh-share: 共享工作区同步已启动 ' + sharedCount + ' 个')
      } catch (error) {
        logger?.warn?.('dsh-share: 同步启动失败 ' + String(error?.message ?? error))
      }
    })
  }
  tryBind(PEER_PORT_DEFAULT, PEER_PORT_TRIES)
}

/* ───────────────────────── M1：计划包导出 / 导入 ───────────────────────── */

const SHARE_HOME = join(dshHome(), 'dsh-share')

/* ───────────────────────── 0.23.2：共享对话（只读镜像） ───────────────────────── */

const SESSION_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

function syncSessionsRoot() {
  return join(dshHome(), 'sessions')
}

/* DSH 用 --<盘符>-<路径>-- 并把非 [A-Za-z0-9._-] 转成 ~XXXX（UTF-16 码元） */
function syncEscapeCwdDir(cwd) {
  /* 分隔符先合并成一个 '-'（C:\Users 会被 DSH 写成 C-Users，不是 C--Users） */
  const body = String(cwd).replace(/[\\/:]+/g, '-')
  let out = '--'
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i)
    const ch = body[i]
    const plain =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      ch === '.' ||
      ch === '_' ||
      ch === '-' ||
      ch === ' '
    if (plain) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out + '--'
}

/* 会话文件是多帧 zstd：按魔数切帧逐帧解压（单帧解压只能拿到第一帧） */
function syncReadSessionFile(file) {
  let raw
  try {
    raw = readFileSync(file)
  } catch {
    return null
  }
  const offsets = []
  for (let i = 0; i + 3 < raw.length; i++) {
    if (
      raw[i] === SESSION_MAGIC[0] &&
      raw[i + 1] === SESSION_MAGIC[1] &&
      raw[i + 2] === SESSION_MAGIC[2] &&
      raw[i + 3] === SESSION_MAGIC[3]
    ) {
      offsets.push(i)
    }
  }
  if (offsets.length === 0) return null
  const chunks = []
  for (let k = 0; k < offsets.length; k++) {
    const end = k + 1 < offsets.length ? offsets[k + 1] : raw.length
    try {
      chunks.push(zstdDecompressSync(raw.subarray(offsets[k], end)))
    } catch {
      /* 单帧损坏（写到一半）跳过，不影响其余帧 */
    }
  }
  const events = []
  for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      /* 尾部半行忽略 */
    }
  }
  return events
}

function syncSessionTextOf(parts) {
  return (parts ?? [])
    .filter((part) => part?.type === 'text')
    .map((part) => String(part.text ?? ''))
    .join('\n')
    .trim()
}

function syncSessionMessages(events) {
  const out = []
  for (const ev of events ?? []) {
    if (ev?.type === 'user/message') {
      const text = syncSessionTextOf(ev.data?.content)
      if (!text) continue
      out.push({
        role: 'user',
        kind: String(ev.data?.source?.kind ?? 'user'),
        text,
        seq: ev.seq ?? null,
        time: ev.time ?? null,
      })
    } else if (ev?.type === 'assistant/message') {
      const parts = ev.data?.message?.content ?? []
      const text = syncSessionTextOf(parts)
      const reasoning = (parts ?? [])
        .filter((part) => part?.type === 'reasoning')
        .map((part) => String(part.text ?? ''))
        .join('\n')
        .trim()
      if (!text && !reasoning) continue
      out.push({ role: 'assistant', text, reasoning: reasoning || null, seq: ev.seq ?? null, time: ev.time ?? null })
    }
  }
  return out
}

function syncSessionMetaOf(file, events) {
  const header = (events ?? []).find((ev) => ev?.type === 'session') ?? {}
  let title = null
  for (let i = (events ?? []).length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type === 'session/title') {
      title =
        String(ev?.data?.title ?? ev?.data?.text ?? ev?.data?.value ?? '').trim() || null
      if (title) break
    }
  }
  const lastTime = (events ?? []).reduce((max, ev) => Math.max(max, Number(ev?.time ?? 0)), 0)
  const dirName = basename(dirname(file))
  return {
    id: String(header.id ?? dirName.replace(/^session-/, '')),
    cwd: header.cwd ?? null,
    createdAt: header.createdAt ?? null,
    seeded: Boolean(header.isSeeded),
    title,
    events: (events ?? []).length,
    messages: syncSessionMessages(events).length,
    lastTime: lastTime || Number(header.createdAt ?? 0) || null,
    path: file,
  }
}

/* 先按 escaping 猜目录，猜不到就扫全部会话目录比对 cwd */
function syncSessionDirFor(root) {
  const direct = join(syncSessionsRoot(), syncEscapeCwdDir(root))
  if (existsSync(direct)) return [direct]
  const found = []
  let entries = []
  try {
    entries = readdirSync(syncSessionsRoot(), { withFileTypes: true })
  } catch {
    return found
  }
  const target = resolve(String(root)).toLowerCase()
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(syncSessionsRoot(), entry.name)
    let subs = []
    try {
      subs = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sub of subs) {
      if (!sub.isDirectory() || !sub.name.startsWith('session-')) continue
      const file = join(dir, sub.name, 'session.v4.jsonl.zstd')
      if (!existsSync(file)) continue
      const header = syncReadSessionFile(file)?.[0]
      if (String(header?.cwd ?? '').toLowerCase() === target) {
        found.push(dir)
        break
      }
    }
  }
  return found
}

function syncListWorkspaceSessions(state, root) {
  const dirs = syncSessionDirFor(root)
  const list = []
  for (const dir of dirs) {
    let subs = []
    try {
      subs = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sub of subs) {
      if (!sub.isDirectory() || !sub.name.startsWith('session-')) continue
      const file = join(dir, sub.name, 'session.v4.jsonl.zstd')
      if (!existsSync(file)) continue
      const events = syncReadSessionFile(file)
      if (!events?.length) continue
      list.push(syncSessionMetaOf(file, events))
    }
  }
  list.sort((a, b) => Number(b.lastTime ?? 0) - Number(a.lastTime ?? 0))
  return list.slice(0, 30)
}

async function syncFetchPeerJson(state, peerId, path, logger) {
  const bases = candidateBases(state, peerId, null)
  for (const base of bases) {
    try {
      const response = await fetch(base.replace(/\/+$/, '') + '/dsh-share/api' + path, {
        headers: peerAuthHeaders(state),
        signal: AbortSignal.timeout(12000),
      })
      if (!response.ok) continue
      return await response.json()
    } catch (error) {
      logger?.debug?.('dsh-share: 对端会话请求失败 ' + peerId + ' ' + String(error?.message ?? error))
    }
  }
  return null
}

function syncFindSharedRoot(state, wid) {
  const entry = (state.sharedWorkspaces ?? []).find(
    (item) => syncWidOf(item) === wid || String(item?.origin?.wid ?? '') === wid,
  )
  return entry ? syncRootOf(entry) : null
}

function syncHandoffMarkdown(options) {
  const { title, wid, root, session, messages, peer } = options
  const stamp = new Date().toISOString()
  const lines = [
    '# 共享对话交接单',
    '',
    '- 生成时间：' + stamp,
    '- 共享工作区：' + (title ?? root) + '（' + wid + '）',
    '- 会话：' + (session?.title ?? session?.id ?? '未命名'),
    '- 会话来源机器：' + (peer ?? '本机'),
    '- 消息条数：' + messages.length,
    '',
    '> 这是一份**只读快照**。接着做的智能体读完本文件后，直接在共享工作区里继续即可；',
    '> 需要补看文件时用 read/grep 打开工作区里的对应路径。',
    '',
    '---',
    '',
  ]
  for (const msg of messages) {
    const who = msg.role === 'user' ? (msg.kind === 'synthetic' ? '用户（系统注入）' : '用户') : '智能体'
    const when = msg.time ? new Date(Number(msg.time)).toISOString().replace('T', ' ').slice(0, 19) : ''
    lines.push('## ' + who + (when ? ' · ' + when : ''))
    lines.push('')
    lines.push(msg.text || '（本条无文本内容）')
    lines.push('')
  }
  lines.push('---')
  lines.push('')
  lines.push('## 交接说明')
  lines.push('')
  lines.push('请接着上面的对话继续完成任务。共享工作区里的文件状态已经是双方同步后的最新版本。')
  return lines.join('\n')
}

/* ───────────────────────── 0.23.0：共享工作区实时同步引擎 ───────────────────────── */

const SYNC_FILE_HARD_MAX = 64 * 1024 * 1024
const SYNC_SKIP_DIRS = new Set(['.git', 'node_modules', '.dsh-share', 'dist', 'build', '.next', '.cache', '.idea', '.vscode'])
const SYNC_SKIP_RE = [/\.log$/i, /\.tar\.gz$/i, /^\.tmp-/i, /\.dsh-tmp$/i, /\.conflict$/i]

function syncWidOf(entry) {
  return String(entry?.wid ?? entry?.origin?.wid ?? entry?.id ?? '')
}

function syncRootOf(entry) {
  return String(entry?.path ?? entry?.dir ?? '')
}

/* 5 秒是下限：再快会让事件读取与网络轮询过密 */
function syncIntervalOf(state, entry) {
  const raw = Number(entry?.sync?.interval ?? state?.syncDefaults?.interval ?? 30)
  if (!Number.isFinite(raw)) return 30
  return Math.min(3600, Math.max(5, Math.round(raw)))
}

function syncEnsure(state, entry) {
  if (!entry) return null
  if (!entry.id) entry.id = randomUUID()
  if (!entry.wid) entry.wid = 'wid-' + createHash('sha256').update(syncRootOf(entry)).digest('hex').slice(0, 12)
  if (!entry.ownerPeerId) {
    entry.ownerPeerId = entry.sharedBy === 'self' ? state.identity.peerId : String(entry?.origin?.peerId ?? '')
  }
  if (!entry.sync || typeof entry.sync !== 'object') {
    entry.sync = {
      enabled: true,
      interval: null,
      cursor: {},
      stats: { filesOut: 0, filesIn: 0, eventsOut: 0, eventsIn: 0 },
      lastSyncAt: null,
      lastError: null,
    }
  }
  if (!entry.sync.cursor || typeof entry.sync.cursor !== 'object') entry.sync.cursor = {}
  const pending = state.syncPendingConfig?.[syncWidOf(entry)]
  if (pending) {
    if (Number(pending.interval) > 0) entry.sync.interval = Number(pending.interval)
    if (typeof pending.enabled === 'boolean') entry.sync.enabled = pending.enabled
    delete state.syncPendingConfig[syncWidOf(entry)]
  }
  if (!entry.sync.stats || typeof entry.sync.stats !== 'object') {
    entry.sync.stats = { filesOut: 0, filesIn: 0, eventsOut: 0, eventsIn: 0 }
  }
  return entry
}

function syncConfigFile() {
  return join(SHARE_HOME, 'sync.json')
}

function persistSync(state) {
  try {
    mkdirSync(SHARE_HOME, { recursive: true })
    const workspaces = {}
    for (const entry of state.sharedWorkspaces ?? []) {
      workspaces[syncWidOf(entry)] = {
        enabled: entry.sync?.enabled !== false,
        interval: entry.sync?.interval ?? null,
        lastSyncAt: entry.sync?.lastSyncAt ?? null,
      }
    }
    writeFileSync(
      syncConfigFile(),
      JSON.stringify({ defaults: state.syncDefaults ?? { interval: 30 }, workspaces }, null, 2),
      'utf8',
    )
  } catch {
    /* 配置写盘失败不影响运行 */
  }
}

function loadSyncConfig(state) {
  let raw = null
  try {
    raw = JSON.parse(readFileSync(syncConfigFile(), 'utf8'))
  } catch {
    return
  }
  state.syncDefaults = { interval: 30, ...(raw?.defaults ?? {}) }
  state.syncPendingConfig = raw?.workspaces && typeof raw.workspaces === 'object' ? { ...raw.workspaces } : {}
  for (const entry of state.sharedWorkspaces ?? []) {
    const saved = state.syncPendingConfig[syncWidOf(entry)]
    if (!saved) continue
    if (Number(saved.interval) > 0) entry.sync.interval = Number(saved.interval)
    if (typeof saved.enabled === 'boolean') entry.sync.enabled = saved.enabled
    delete state.syncPendingConfig[syncWidOf(entry)]
  }
}

function migrateSyncState(state) {
  if (!state.syncLoaded) {
    state.syncLoaded = true
    loadSyncConfig(state)
  }
  if (!state.syncDefaults || typeof state.syncDefaults !== 'object') state.syncDefaults = { interval: 30 }
  if (!state.syncTimers) state.syncTimers = new Map()
  if (!state.syncRunning) state.syncRunning = new Set()
  if (!state.syncCache) state.syncCache = new Map()
  for (const entry of state.sharedWorkspaces ?? []) syncEnsure(state, entry)
}

function syncPeersOf(state, entry) {
  const me = state.identity.peerId
  const ids = new Set()
  for (const member of state.group?.members ?? []) {
    if (member?.peerId && member.peerId !== me) ids.add(String(member.peerId))
  }
  const origin = String(entry?.origin?.peerId ?? '')
  if (origin && origin !== me) ids.add(origin)
  const pinned = String(entry?.peerId ?? '')
  if (pinned && pinned !== me) ids.add(pinned)
  return [...ids]
}

/* 路径穿越防护：所有相对路径必须落在工作区根内 */
function syncInside(root, rel) {
  const rootAbs = resolve(root)
  const target = resolve(rootAbs, rel)
  return target === rootAbs || target.startsWith(rootAbs + sep) ? target : null
}

function syncWalk(root, rel, out) {
  let list
  try {
    list = readdirSync(join(root, rel), { withFileTypes: true })
  } catch {
    return
  }
  for (const item of list) {
    const name = String(item.name)
    const relPath = rel ? rel + '/' + name : name
    if (item.isDirectory()) {
      if (!SYNC_SKIP_DIRS.has(name)) syncWalk(root, relPath, out)
      continue
    }
    if (!item.isFile()) continue
    if (SYNC_SKIP_RE.some((re) => re.test(name))) continue
    let st
    try {
      st = statSync(join(root, relPath))
    } catch {
      continue
    }
    if (st.size > SYNC_FILE_HARD_MAX) continue
    out.push({ path: relPath, size: st.size, mtimeMs: Math.floor(st.mtimeMs), sha1: null })
  }
}

function syncSha1(file) {
  try {
    return createHash('sha1').update(readFileSync(file)).digest('hex').slice(0, 16)
  } catch {
    return null
  }
}

/* manifest 带 3 秒缓存：5 秒档位下避免重复哈希整棵树 */
function syncManifest(state, entry) {
  const root = syncRootOf(entry)
  if (!root || !existsSync(root)) return null
  if (!state.syncCache) state.syncCache = new Map()
  const cached = state.syncCache.get(root)
  if (cached && Date.now() - cached.at < 3000) return cached
  const files = []
  syncWalk(root, '', files)
  const previous = new Map((cached?.files ?? []).map((file) => [file.path, file]))
  for (const file of files) {
    const old = previous.get(file.path)
    file.sha1 =
      old && old.size === file.size && old.mtimeMs === file.mtimeMs ? old.sha1 : syncSha1(join(root, file.path))
  }
  const value = { at: Date.now(), root, files }
  state.syncCache.set(root, value)
  return value
}

/* 远端有、本地没有或内容不同的文件 */
function syncDiff(localFiles, remoteFiles) {
  const mine = new Map((localFiles ?? []).map((file) => [file.path, file]))
  const pull = []
  for (const remote of remoteFiles ?? []) {
    if (!remote || typeof remote.path !== 'string' || !remote.path) continue
    const local = mine.get(remote.path)
    if (!local) {
      pull.push({ path: remote.path, reason: 'missing', size: remote.size })
      continue
    }
    if (local.sha1 && remote.sha1 && local.sha1 !== remote.sha1) {
      const localNewer = Number(local.mtimeMs ?? 0) > Number(remote.mtimeMs ?? 0)
      pull.push({ path: remote.path, reason: localNewer ? 'conflict' : 'changed', size: remote.size })
    }
  }
  return pull
}

async function syncPullFile(state, entry, peerId, rel, logger) {
  const root = syncRootOf(entry)
  const target = syncInside(root, rel)
  if (!target) return { ok: false, error: 'path-escape' }
  const wid = syncWidOf(entry)
  const bases = candidateBases(state, peerId, null)
  for (const base of bases) {
    try {
      const url =
        base.replace(/\/+$/, '') +
        '/dsh-share/api/sync/blob?wid=' +
        encodeURIComponent(wid) +
        '&path=' +
        encodeURIComponent(rel)
      const response = await fetch(url, { headers: peerAuthHeaders(state), signal: AbortSignal.timeout(30000) })
      if (!response.ok) continue
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.length > SYNC_FILE_HARD_MAX) return { ok: false, error: 'too-large' }
      mkdirSync(dirname(target), { recursive: true })
      const temp = target + '.dsh-tmp'
      writeFileSync(temp, bytes)
      if (existsSync(target)) {
        let current = null
        try {
          current = readFileSync(target)
        } catch {
          current = null
        }
        if (current && !current.equals(bytes)) {
          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
          const mark = '.' + String(peerId).slice(0, 6)
          try {
            copyFileSync(target, target + mark + '-' + stamp + '.conflict')
            entry.sync.lastConflict = basename(target) + mark + '-' + stamp + '.conflict'
          } catch {
            /* 冲突副本尽力而为，绝不因此丢原文件 */
          }
        }
      }
      copyFileSync(temp, target)
      try {
        unlinkSync(temp)
      } catch {
        /* 忽略 */
      }
      const mtime = Number(response.headers.get('x-file-mtime') ?? 0)
      if (mtime > 0) {
        try {
          utimesSync(target, new Date(mtime), new Date(mtime))
        } catch {
          /* 忽略 */
        }
      }
      return { ok: true, bytes: bytes.length }
    } catch (error) {
      logger?.debug?.('dsh-share: 同步拉取失败 ' + rel + ' ' + String(error?.message ?? error))
    }
  }
  return { ok: false, error: 'unreachable' }
}

async function syncTickWorkspace(state, entry, logger) {
  syncEnsure(state, entry)
  const peers = syncPeersOf(state, entry)
  if (peers.length === 0) return { ok: false, error: 'no-peer' }
  const manifest = syncManifest(state, entry)
  if (!manifest) {
    entry.sync.lastError = 'path-missing'
    return { ok: false, error: 'path-missing' }
  }
  const wid = syncWidOf(entry)
  const files = manifest.files.map(({ path, size, mtimeMs, sha1 }) => ({ path, size, mtimeMs, sha1 }))
  const summary = { peers: [], pulled: [], conflicts: [], errors: [] }
  for (const peerId of peers) {
    const result = await deliver(state, {
      peerId,
      route: '/dsh-share/api/sync/manifest',
      payload: { wid, title: entry.title ?? null, ownerPeerId: entry.ownerPeerId ?? null, files },
      timeoutMs: 15000,
      kind: 'sync',
      id: 'sync-' + wid + '-' + peerId.slice(0, 8),
      queue: false,
      logger,
    })
    if (!result.ok || !result.body?.ok) {
      summary.errors.push({ peerId, error: result.error ?? result.body?.error ?? 'unreachable' })
      continue
    }
    summary.peers.push(peerId)
    const pull = syncDiff(files, result.body.files ?? [])
    for (const item of pull) {
      const got = await syncPullFile(state, entry, peerId, item.path, logger)
      if (got.ok) summary.pulled.push(item.path)
      else summary.errors.push({ peerId, path: item.path, error: got.error })
      if (item.reason === 'conflict') summary.conflicts.push(item.path)
    }
  }
  entry.sync.lastSyncAt = new Date().toISOString()
  entry.sync.lastError = summary.errors.length ? String(summary.errors[0]?.error ?? 'error') : null
  entry.sync.stats.filesIn = Number(entry.sync.stats.filesIn ?? 0) + summary.pulled.length
  entry.sync.stats.filesOut = Number(entry.sync.stats.filesOut ?? 0) + files.length
  if (summary.pulled.length && state.syncCache) state.syncCache.delete(syncRootOf(entry))
  return { ok: true, ...summary }
}

function stopSync(state, entry) {
  const wid = syncWidOf(entry)
  const current = state.syncTimers?.get(wid)
  if (current?.timer) clearInterval(current.timer)
  state.syncTimers?.delete(wid)
  state.syncRunning?.delete(wid)
}

function startSync(state, entry, logger) {
  if (!entry) return null
  migrateSyncState(state)
  syncEnsure(state, entry)
  stopSync(state, entry)
  if (entry.sync?.enabled === false) return null
  const intervalMs = syncIntervalOf(state, entry) * 1000
  const wid = syncWidOf(entry)
  const timer = setInterval(() => {
    if (entry.sync?.enabled === false) return
    if (state.syncRunning.has(wid)) return
    state.syncRunning.add(wid)
    syncTickWorkspace(state, entry, logger)
      .catch(() => {})
      .finally(() => state.syncRunning.delete(wid))
  }, intervalMs)
  timer.unref?.()
  state.syncTimers.set(wid, { timer, intervalMs, at: Date.now() })
  return { wid, intervalMs }
}

function syncView(state, entry) {
  const wid = syncWidOf(entry)
  const current = state.syncTimers?.get(wid)
  return {
    enabled: entry?.sync?.enabled !== false,
    interval: syncIntervalOf(state, entry),
    peers: syncPeersOf(state, entry),
    lastSyncAt: entry?.sync?.lastSyncAt ?? null,
    lastError: entry?.sync?.lastError ?? null,
    lastConflict: entry?.sync?.lastConflict ?? null,
    stats: entry?.sync?.stats ?? null,
    running: Boolean(state.syncRunning?.has(wid)),
    nextAt: current ? new Date(current.at + current.intervalMs).toISOString() : null,
  }
}

/* ───────────────────────── 鉴权（v0.19.0） ───────────────────────── */

const PUBLIC_ROUTES = new Set([
  '/health',
  '/handshake',
  '/pair/redeem',
  '/pair/join',
  '/group/join',
  '/pair/diagnose',
  '/invite/incoming',
  '/workspace/package',
])

function loadSecret() {
  const file = join(SHARE_HOME, 'secret.json')
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const token = String(parsed?.secret ?? '')
    if (/^[0-9a-f]{16,}$/.test(token)) return token
  } catch {}
  const token = randomBytes(24).toString('hex')
  try {
    mkdirSync(SHARE_HOME, { recursive: true })
    writeFileSync(file, JSON.stringify({ secret: token, at: new Date().toISOString() }, null, 2))
  } catch {}
  return token
}

/** 内网地址（含回环、私有段、链路本地）。 */
function isPrivateAddress(addr) {
  const value = String(addr ?? '').replace(/^::ffff:/, '')
  if (!value) return true
  if (value === '::1' || value === '127.0.0.1') return true
  if (/^127\./.test(value)) return true
  if (/^10\./.test(value)) return true
  if (/^192\.168\./.test(value)) return true
  if (/^169\.254\./.test(value)) return true
  const m = value.match(/^172\.(\d+)\./)
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(value)) return true
  return false
}

/**
 * 本机或同内网直连、且没有经过反代头 → 视为可信（用来喂网页面板）。
 * 经 cloudflared 之类反代进来的请求一定带 cf-connecting-ip / x-forwarded-for，一律要求密钥。
 */
function isTrustedLocal(req) {
  const forwarded = req.headers['cf-connecting-ip'] ?? req.headers['x-forwarded-for'] ?? req.headers['x-real-ip']
  if (forwarded) return false
  return isPrivateAddress(req.socket?.remoteAddress)
}

function incomingToken(req, url) {
  return String(req.headers['x-dsh-share-token'] ?? url.searchParams.get('shareToken') ?? '')
}

function authorizeRequest(state, req, route, url) {
  if (PUBLIC_ROUTES.has(route)) return true
  if (!req.__dshSharePeer && isTrustedLocal(req)) return true
  const token = incomingToken(req, url)
  if (!token) return false
  const accepted = [state.secret, state.group?.secret].filter((value) => typeof value === 'string' && value)
  return accepted.includes(token)
}

/** 本机信任来源访问某个目录时自动登记，远端只能访问已登记的目录。 */
function allowDirIfLocal(state, req, dir) {
  if (!dir || req.__dshSharePeer || !isTrustedLocal(req)) return
  try {
    if (!state.allowedDirs) state.allowedDirs = new Set()
    state.allowedDirs.add(resolve(String(dir)))
  } catch {}
}

function peerAuthHeaders(state) {
  const token = state.group?.secret ?? state.secret
  return token ? { 'x-dsh-share-token': token } : {}
}

/** 目录必须属于已共享范围，才允许读写。 */
function sharedDirAllowed(state, dir) {
  if (!dir) return false
  let target
  try {
    target = resolve(String(dir))
  } catch {
    return false
  }
  const roots = [
    state.lease?.dir,
    state.workspaceRoot,
    ...(state.allowedDirs ? [...state.allowedDirs] : []),
    ...(state.sharedWorkspaces ?? []).map((item) => item?.dir),
  ]
    .filter(Boolean)
    .map((item) => {
      try {
        return resolve(String(item))
      } catch {
        return null
      }
    })
    .filter(Boolean)
    .concat([resolve(SHARE_HOME, 'ws')])
  return roots.some((root) => target === root || target.startsWith(root + sep))
}
const PACK_EXT = '.dshshare.tar.gz'
const IGNORE_DIRS = new Set([
  '.git', 'node_modules', '.dsh', '.venv', 'venv', '__pycache__',
  'dist', 'build', '.next', '.turbo', 'target',
])
const MAX_TRANSCRIPT_CHARS = 8 * 1024 * 1024

function slugify(input) {
  return (
    String(input || 'plan')
      .trim()
      .replace(/[\s\\/:*?"<>|]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'plan'
  )
}

function sessionDirFor(workspaceRoot) {
  const mangled =
    '--' +
    workspaceRoot
      .replace(/[\\/:]+/g, '-')
      .replace(/[^A-Za-z0-9._ -]/g, (ch) => {
        const code = ch.codePointAt(0)
        return code > 0xffff ? '' : '~' + code.toString(16).toUpperCase().padStart(4, '0') + '~'
      }) +
    '--'
  return join(homedir(), '.dsh', 'sessions', mangled)
}

function newestSessionFile(dir) {
  let list
  try {
    list = readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  let best = null
  for (const entry of list) {
    if (!entry.isDirectory()) continue
    const file = join(dir, entry.name, 'session.v4.jsonl.zstd')
    try {
      const st = statSync(file)
      if (!best || st.mtimeMs > best.mtimeMs) best = { path: file, mtimeMs: st.mtimeMs, id: entry.name }
    } catch {
      /* 没有该会话包 */
    }
  }
  return best
}

function transcriptTail(file) {
  let text = ''
  try {
    text = zstdDecompressSync(readFileSync(file)).toString('utf8')
  } catch {
    return ''
  }
  if (text.length > MAX_TRANSCRIPT_CHARS) text = text.slice(text.length - MAX_TRANSCRIPT_CHARS)
  return text
}

function walkFiles(root) {
  const out = []
  const walk = (dir) => {
    let ents
    try {
      ents = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of ents) {
      if (entry.isDirectory()) {
        if (!IGNORE_DIRS.has(entry.name)) walk(join(dir, entry.name))
      } else if (entry.isFile()) {
        const abs = join(dir, entry.name)
        let st
        try {
          st = statSync(abs)
        } catch {
          continue
        }
        out.push({ rel: relative(root, abs).split(sep).join('/'), abs, size: st.size })
      }
    }
  }
  walk(root)
  return out
}

function sha256OfText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function sha256OfFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function runTar(argv) {
  const result = spawnSync('tar', argv, { windowsHide: true, encoding: 'utf8' })
  if (result.error) throw new Error('tar 不可用: ' + result.error.message)
  if (result.status !== 0) {
    throw new Error('tar 失败(' + result.status + '): ' + String(result.stderr || '').trim().slice(0, 400))
  }
}

const PACK_EXCLUDES = [
  '--exclude=./node_modules',
  '--exclude=./.git',
  '--exclude=./.dsh',
  '--exclude=./.dsh-share',
  '--exclude=./.venv',
  '--exclude=./venv',
  '--exclude=./__pycache__',
  '--exclude=*.pem',
  '--exclude=*.key',
  '--exclude=*.p12',
  '--exclude=id_rsa*',
  '--exclude=id_ed25519*',
  '--exclude=.env',
  '--exclude=.env.*',
]

function packDir(srcDir, outFile) {
  mkdirSync(dirname(outFile), { recursive: true })
  runTar(['-czf', outFile, ...PACK_EXCLUDES, '-C', srcDir, '.'])
}

function listTarEntries(file) {
  const out = spawnSync('tar', ['-tzf', file], { windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  if (out.status !== 0) return []
  return String(out.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^\.\//, ''))
    .filter(Boolean)
}

function unpackFile(file, destDir) {
  mkdirSync(destDir, { recursive: true })
  runTar(['-xzf', file, '-C', destDir])
}

function uniqueDir(base) {
  if (!existsSync(base)) return base
  for (let i = 2; i < 1000; i += 1) {
    const candidate = base + '-' + i
    if (!existsSync(candidate)) return candidate
  }
  return base + '-' + Date.now()
}

function registerPlanTools(ctx, state) {
  const disposers = []

  disposers.push(
    ctx.tools.register({
      name: 'collab_export_plan',
      description:
        'Export a portable collaboration plan package (.dshshare.tar.gz): plan brief, handoff context, session transcript tail, workspace files, and a sha256 manifest. Another DSH account can import it to inherit the plan and continue the work.',
      parameters: {
        type: 'object',
        properties: {
          workspace: { type: 'string', description: 'Workspace root to archive. Defaults to the process working directory.' },
          title: { type: 'string', description: 'Plan title, also used for the file name.' },
          plan: { type: 'string', description: 'Markdown plan / brief the receiver should execute.' },
          context: { type: 'string', description: 'Handoff context: what is done, what remains, decisions, gotchas.' },
          includeFiles: { type: 'boolean', description: 'Archive workspace files (default true).' },
          includeTranscript: { type: 'boolean', description: 'Archive the session transcript tail (default true).' },
          out: { type: 'string', description: 'Output .dshshare.tar.gz path.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(args = {}) {
        const root = resolve(args.workspace || process.cwd())
        if (!existsSync(root)) throw new Error('工作区不存在: ' + root)
        const title = String(args.title || 'untitled-plan')
        const slug = slugify(title)
        const outFile = resolve(args.out || join(SHARE_HOME, 'out', slug + PACK_EXT))
        const stage = mkdtempSync(join(tmpdir(), 'dshshare-'))
        try {
          const planDir = join(stage, 'plan')
          mkdirSync(planDir, { recursive: true })
          const planText = String(args.plan || '# ' + title + '\n\n（未提供计划正文）\n')
          const contextText = String(args.context || '')
          writeFileSync(join(planDir, 'plan.md'), planText, 'utf8')
          writeFileSync(join(planDir, 'context.md'), contextText, 'utf8')

          const manifest = {
            schema: 1,
            kind: 'dsh-share-plan',
            version: VERSION,
            title,
            createdAt: new Date().toISOString(),
            origin: { peerId: state.identity.peerId, name: state.identity.name, hostname: hostname(), workspace: root },
            plan: { path: 'plan/plan.md', sha256: sha256OfText(planText) },
            context: { path: 'plan/context.md', sha256: sha256OfText(contextText) },
            files: [],
            transcript: null,
          }

          if (args.includeTranscript !== false) {
            const info = newestSessionFile(sessionDirFor(root))
            const text = info ? transcriptTail(info.path) : ''
            if (text) {
              writeFileSync(join(planDir, 'transcript.jsonl'), text, 'utf8')
              manifest.transcript = {
                path: 'plan/transcript.jsonl',
                sessionId: info.id,
                chars: text.length,
                note: 'zstd 解压后的原始会话 JSONL 尾部，可能含敏感内容，导入后自行审查',
                sha256: sha256OfText(text),
              }
            }
          }

          if (args.includeFiles !== false) {
            const filesDir = join(stage, 'files')
            mkdirSync(filesDir, { recursive: true })
            for (const item of walkFiles(root)) {
              const target = join(filesDir, item.rel)
              mkdirSync(dirname(target), { recursive: true })
              copyFileSync(item.abs, target)
              manifest.files.push({ path: 'files/' + item.rel, size: item.size, sha256: sha256OfFile(target) })
            }
          }

          writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
          packDir(stage, outFile)

          return {
            ok: true,
            out: outFile,
            title,
            files: manifest.files.length,
            bytes: statSync(outFile).size,
            hasTranscript: Boolean(manifest.transcript),
            nextStep: '把该文件交给对方（配对码通道或 U 盘/网盘），对方执行 collab_import_plan 即可继承计划与文件',
          }
        } finally {
          try {
            rmSync(stage, { recursive: true, force: true })
          } catch {
            /* 清理失败不影响结果 */
          }
        }
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'collab_import_plan',
      description:
        'Import a collaboration plan package produced by collab_export_plan: verify every sha256, unpack plan/context/transcript/files, and optionally open the result as a new workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the .dshshare.tar.gz file.' },
          dest: { type: 'string', description: 'Target directory. Defaults to a sibling folder named after the package.' },
          title: { type: 'string', description: 'Workspace title override.' },
          openWorkspace: { type: 'boolean', description: 'Create a DSH workspace for the imported folder (default true).' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(args = {}) {
        const file = resolve(String(args.path || ''))
        if (!existsSync(file)) throw new Error('找不到计划包: ' + file)
        const dest = uniqueDir(resolve(args.dest || join(dirname(file), slugify(basename(file).replace(PACK_EXT, '')))))
        unpackFile(file, dest)

        let manifest = null
        try {
          manifest = JSON.parse(readFileSync(join(dest, 'manifest.json'), 'utf8'))
        } catch {
          throw new Error('计划包缺少 manifest.json，可能不是 dsh-share 生成的包')
        }

        const missing = []
        const mismatched = []
        const checked = []
        const verifyEntry = (entry) => {
          const abs = join(dest, entry.path)
          if (!existsSync(abs)) {
            missing.push(entry.path)
            return
          }
          const actual = sha256OfFile(abs)
          if (entry.sha256 && actual !== entry.sha256) mismatched.push({ path: entry.path, expected: entry.sha256, actual })
          else checked.push(entry.path)
        }
        if (manifest.plan) verifyEntry(manifest.plan)
        if (manifest.context && manifest.context.sha256) verifyEntry(manifest.context)
        if (manifest.transcript) verifyEntry(manifest.transcript)
        for (const entry of manifest.files || []) verifyEntry(entry)

        const title = String(args.title || manifest.title || 'imported-plan')
        let workspace = null
        if (args.openWorkspace !== false) {
          try {
            const registry = ctx.get('workspaceRegistry')
            if (registry && typeof registry.create === 'function') {
              const ws = await registry.create(dest, sharedWorkspaceTitle(title))
              workspace = { id: ws?.id ?? null, path: ws?.path ?? dest, title: ws?.title ?? title }
            }
          } catch (error) {
            workspace = { error: String(error?.message || error) }
          }
        }

        return {
          ok: mismatched.length === 0 && missing.length === 0,
          dir: dest,
          title,
          origin: manifest.origin || null,
          files: (manifest.files || []).length,
          verified: checked.length,
          missing,
          mismatched,
          planPath: manifest.plan ? join(dest, manifest.plan.path) : null,
          contextPath: manifest.context ? join(dest, manifest.context.path) : null,
          transcriptPath: manifest.transcript ? join(dest, manifest.transcript.path) : null,
          workspace,
          nextStep: '读 plan.md 与 context.md，按计划继续；文件已在 dir 下',
        }
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'collab_dispatch',
      description: 'Dispatch a task to another DSH account in the collaboration group; it lands in that account inbox and is saved into .dsh-share/tasks with a sender-prefixed header when accepted.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Task title.' },
          body: { type: 'string', description: 'Task body / instructions.' },
          peerId: { type: 'string', description: 'Target peer id from share_status.' },
          url: { type: 'string', description: 'Explicit peer base URL (cross-network).' },
        },
        required: ['body'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(args = {}) {
        return dispatchTask(state, args, null)
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'collab_tasks',
      description: 'List pending dispatched tasks, accept one (writes a sender-prefixed markdown file), or decline it.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'accept', 'decline'] },
          id: { type: 'string', description: 'Task id for accept/decline.' },
          dir: { type: 'string', description: 'Workspace root to write the task file into (defaults to host workspace).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(args = {}) {
        const pending = (state.inbox ?? []).filter((entry) => entry.kind === 'task')
        if (args.action === 'list' || !args.action) return { pending: pending.map(taskView) }
        const item = pending.find((entry) => entry.id === args.id)
        if (!item) return { ok: false, error: 'task-not-found', pending: pending.map(taskView) }
        if (args.action === 'decline') {
          state.inbox = (state.inbox ?? []).filter((entry) => entry.id !== item.id)
          return { ok: true, declined: item.id }
        }
        const file = saveTaskFile(state, item, args.dir)
        state.inbox = (state.inbox ?? []).filter((entry) => entry.id !== item.id)
        if (!state.tasks) state.tasks = []
        state.tasks.push({ id: item.id, title: item.title, file, at: Date.now(), from: item.from ?? null })
        return { ok: true, file, title: item.title, dir: args.dir ?? taskWorkspaceRoot(state) }
      },
    }),
  )

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
  })
}

/* ───────────────────────── M3：共享工作区落地 ───────────────────────── */

function pushInbox(state, item) {
  if (!state.inbox) state.inbox = []
  state.inbox.push(item)
  if (state.inbox.length > 50) state.inbox = state.inbox.slice(-50)
  return item
}

const WS_OUT_DIR = () => join(dshHome(), 'workspaces')

function workspaceToken(state) {
  if (!state.wsTokens) state.wsTokens = new Map()
  const token = randomBytes(8).toString('hex')
  state.wsTokens.set(token, { at: Date.now() })
  return token
}

function packWorkspace(root, token) {
  const out = join(SHARE_HOME, 'ws', token + '.tar.gz')
  packDir(root, out)
  return out
}

function importWorkspace(state, tarPath, title) {
  const base = join(WS_OUT_DIR(), slugify(title))
  const dir = uniqueDir(base)
  unpackFile(tarPath, dir)
  return dir
}

async function registerSharedWorkspace(ctx, state, dir, title, origin) {
  const entry = { id: randomUUID(), dir, title, origin, sharedBy: 'peer', at: Date.now(), workspaceId: null }
  try {
    const registry = ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry
    if (registry && typeof registry.create === 'function') {
      const ws = await registry.create(dir, sharedWorkspaceTitle(title))
      entry.workspaceId = ws?.id ?? null
    }
  } catch (error) {
    entry.error = String(error?.message ?? error)
  }
  if (!state.sharedWorkspaces) state.sharedWorkspaces = []
  state.sharedWorkspaces.push(entry)
  return entry
}

/* ───────────────────────── M4：租约独占 + 双向文件同步 ───────────────────────── */

const LEASE_DEFAULT_TTL = LEASE_TTL_MS

function leaseLive(state) {
  const lease = state.lease
  if (!lease) return null
  if (Date.now() > (lease.expiresAt ?? 0)) {
    state.lease = null
    return null
  }
  return lease
}

function leaseView(state) {
  const lease = leaseLive(state)
  if (!lease) return { held: false, holder: null, expiresAt: null, workspaceId: null, dir: null, mine: false }
  return {
    held: true,
    holder: { peerId: lease.holderPeerId, name: lease.holderName },
    mine: lease.holderPeerId === state.identity.peerId,
    expiresAt: lease.expiresAt,
    workspaceId: lease.workspaceId ?? null,
    dir: lease.dir ?? null,
    ttlMs: LEASE_DEFAULT_TTL,
  }
}

function claimLease(state, input) {
  const live = leaseLive(state)
  const me = state.identity
  const workspaceId = String(input?.workspaceId ?? 'default')
  if (live && !live.own && live.holderPeerId !== me.peerId && (live.workspaceId ?? 'default') === workspaceId) {
    return { ok: false, error: 'lease-held', holder: { peerId: live.holderPeerId, name: live.holderName }, expiresAt: live.expiresAt }
  }
  const ttlMs = Math.min(Math.max(Number(input?.ttlMs ?? LEASE_DEFAULT_TTL), 10_000), 10 * 60_000)
  state.lease = {
    workspaceId,
    dir: input?.dir ?? live?.dir ?? null,
    holderPeerId: me.peerId,
    holderName: me.name,
    since: Date.now(),
    expiresAt: Date.now() + ttlMs,
    own: true,
  }
  return { ok: true, lease: leaseView(state) }
}

function releaseLease(state, input) {
  const live = leaseLive(state)
  if (!live) return { ok: true, released: false }
  if (live.holderPeerId !== state.identity.peerId && live.holderPeerId !== input?.forceAs) return { ok: false, error: 'not-holder' }
  state.lease = null
  return { ok: true, released: true }
}

function safeJoin(root, rel) {
  const base = resolve(root)
  const target = resolve(base, String(rel ?? '').replace(/^[/\\]+/, ''))
  if (target !== base && !target.startsWith(base + sep)) return null
  return target
}

const AUTHORS_DIRNAME = '.dsh-share'
const AUTHORS_FILENAME = 'authors.json'

function authorsFileFor(root) {
  return join(root, AUTHORS_DIRNAME, AUTHORS_FILENAME)
}

function loadAuthors(root) {
  try {
    const file = authorsFileFor(root)
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveAuthors(root, authors) {
  try {
    const file = authorsFileFor(root)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(authors, null, 2))
    return true
  } catch {
    return false
  }
}

// 记录「谁写的」：本地写用本机身份，远端写优先信 fromPeerId（并在已知成员里补名字）
function rememberAuthor(state, root, rel, fromPeerId, override) {
  const authors = loadAuthors(root)
  const peerId = String(override?.peerId ?? fromPeerId ?? state.identity.peerId)
  const known = Array.isArray(state.group?.members) ? state.group.members : []
  const member = known.find((item) => item && item.peerId === peerId)
  const isSelf = peerId === state.identity.peerId
  const entry = {
    peerId,
    name: override?.name ?? (isSelf ? peerView(state).name : member?.name ?? null),
    uid: override?.uid ?? (isSelf ? state.identity.uid ?? null : member?.uid ?? null),
    ordinal: override?.ordinal ?? (isSelf ? state.identity.ordinal ?? null : member?.ordinal ?? null),
    at: Date.now(),
  }
  authors[String(rel).split(sep).join('/')] = entry
  saveAuthors(root, authors)
  return entry
}

function authorView(state, author) {
  if (!author) return null
  return {
    peerId: author.peerId ?? null,
    name: author.name ?? null,
    uid: author.uid ?? null,
    ordinal: author.ordinal ?? null,
    at: author.at ?? null,
    mine: author.peerId === state.identity.peerId,
  }
}

function fileEntry(root, abs, authors) {
  const st = statSync(abs)
  const rel = relative(root, abs).split(sep).join('/')
  return {
    rel,
    size: st.size,
    mtime: Math.floor(st.mtimeMs),
    sha256: sha256OfFile(abs),
    author: null,
  }
}

function listWorkspaceFiles(root, state) {
  const authors = loadAuthors(root)
  return walkFiles(root)
    .filter((item) => !item.rel.startsWith('.dsh-share/') && !item.rel.startsWith('.dsh-share\\'))
    .map((item) => {
      const entry = fileEntry(root, item.abs, null)
      entry.author = authorView(state, authors[entry.rel])
      return entry
    })
}

async function syncWithPeer(state, peerBase, root, logger) {
  const local = new Map(listWorkspaceFiles(root).map((item) => [item.rel, item]))
  const remoteRes = await fetch(peerBase + '/dsh-share/api/files/list?dir=' + encodeURIComponent(root), {
    headers: peerAuthHeaders(state),
  })
  if (!remoteRes.ok) return { peer: peerBase, ok: false, error: 'list-failed', status: remoteRes.status }
  const remote = new Map(((await remoteRes.json())?.files ?? []).map((item) => [item.rel, item]))
  const pulled = []
  const pushed = []
  const conflicts = []

  for (const [rel, rem] of remote) {
    const loc = local.get(rel)
    if (!loc) {
      const src = await fetch(
        peerBase + '/dsh-share/api/files/get?dir=' + encodeURIComponent(root) + '&rel=' + encodeURIComponent(rel),
        { headers: peerAuthHeaders(state) },
      )
      if (!src.ok) {
        conflicts.push({ rel, why: 'pull-failed', status: src.status })
        continue
      }
      const target = safeJoin(root, rel)
      if (!target) {
        conflicts.push({ rel, why: 'unsafe-path' })
        continue
      }
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, Buffer.from(await src.arrayBuffer()))
      pulled.push(rel)
      continue
    }
    if (loc.sha256 === rem.sha256) continue
    if (rem.mtime > loc.mtime + 1000) {
      const src = await fetch(
        peerBase + '/dsh-share/api/files/get?dir=' + encodeURIComponent(root) + '&rel=' + encodeURIComponent(rel),
        { headers: peerAuthHeaders(state) },
      )
      if (!src.ok) {
        conflicts.push({ rel, why: 'pull-failed' })
        continue
      }
      const target = safeJoin(root, rel)
      if (!target) continue
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, Buffer.from(await src.arrayBuffer()))
      pulled.push(rel)
    } else if (loc.mtime > rem.mtime + 1000) {
      const bytes = readFileSync(join(root, rel))
      const put = await fetch(peerBase + '/dsh-share/api/files/put', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...peerAuthHeaders(state) },
        body: JSON.stringify({ dir: root, rel, content: bytes.toString('base64'), mtime: loc.mtime }),
      })
      if (put.ok) pushed.push(rel)
      else conflicts.push({ rel, why: 'push-failed', status: put.status })
    } else {
      conflicts.push({ rel, why: 'same-mtime-different-content' })
    }
  }

  for (const [rel, loc] of local) {
    if (remote.has(rel)) continue
    const bytes = readFileSync(join(root, rel))
    const put = await fetch(peerBase + '/dsh-share/api/files/put', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...peerAuthHeaders(state) },
      body: JSON.stringify({ dir: root, rel, content: bytes.toString('base64'), mtime: loc.mtime }),
    })
    if (put.ok) pushed.push(rel)
    else conflicts.push({ rel, why: 'push-failed', status: put.status })
  }

  logger?.info?.(`dsh-share 同步 ${peerBase}: 拉 ${pulled.length} 推 ${pushed.length} 冲突 ${conflicts.length}`)
  return { peer: peerBase, ok: true, pulled, pushed, conflicts }
}

async function broadcastLease(state, logger) {
  const view = leaseView(state)
  const payload = {
    lease: view.held
      ? {
          workspaceId: view.workspaceId,
          dir: view.dir,
          holderPeerId: view.holder.peerId,
          holderName: view.holder.name,
          since: state.lease?.since ?? Date.now(),
          expiresAt: view.expiresAt,
        }
      : { holderPeerId: null },
  }
  for (const base of peerBases(state)) {
    try {
      await postJson(base + '/dsh-share/api/lease/update', payload, 3000, peerAuthHeaders(state))
    } catch (error) {
      logger?.warn?.(`dsh-share lease 广播失败 ${base}: ${String(error?.message ?? error)}`)
    }
  }
}

function registerLeaseTools(ctx, state) {
  const disposers = []

  disposers.push(
    ctx.tools.register({
      name: 'collab_lease',
      description:
        'Claim, release or inspect the exclusive write lease on a shared workspace. Only the lease holder may push file changes.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['claim', 'release', 'status'], description: 'Lease operation.' },
          dir: { type: 'string', description: 'Workspace directory the lease covers.' },
          ttlMs: { type: 'number', description: 'Claim TTL in ms (10s - 10min).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(args = {}) {
        if (args.action === 'status') return { ok: true, lease: leaseView(state) }
        if (args.action === 'claim') {
          const result = claimLease(state, { dir: args.dir, ttlMs: args.ttlMs })
          if (result.ok) await broadcastLease(state)
          return result
        }
        const result = releaseLease(state, {})
        if (result.ok) await broadcastLease(state)
        return result
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'collab_sync',
      description:
        'Two-way sync a shared workspace directory with every peer in the collaboration group (newer mtime wins, equal mtime + different hash is reported as a conflict).',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Directory to sync. Defaults to the lease directory.' },
          url: { type: 'string', description: 'Extra peer base URL (cross-network).' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(args = {}) {
        const dir = resolve(String(args.dir ?? state.lease?.dir ?? ''))
        if (!dir || !existsSync(dir)) throw new Error('目录不存在: ' + dir)
        const bases = peerBases(state)
        if (args.url) bases.push(String(args.url).replace(/\/+$/, ''))
        const results = []
        for (const base of bases) {
          try {
            results.push(await syncWithPeer(state, base, dir))
          } catch (error) {
            results.push({ peer: base, ok: false, error: String(error?.message ?? error) })
          }
        }
        return { ok: true, dir, peers: bases.length, results }
      },
    }),
  )

  ctx.effect(() => () => {
    for (const dispose of disposers) dispose?.()
  })
}

/* ───────────────────────── M5：任务派发 ───────────────────────── */

const TASK_DIRNAME = '.dsh-share'
const MAX_TASK_BODY = 200_000

function taskWorkspaceRoot(state) {
  const known = state.workspaceRoot ?? state.lease?.dir ?? null
  if (known) return resolve(known)
  // 没有工作区时落到本安装自己的目录，绝不写到插件进程的 cwd
  return join(SHARE_HOME, 'workspace')
}

function taskDir(state) {
  return join(taskWorkspaceRoot(state), TASK_DIRNAME, 'tasks')
}

function taskHeaderLines(state, from) {
  const me = state.dshProfile ?? {}
  const sender = from?.name ?? '对方'
  const lines = [
    '> 发起人：' + sender + (from?.uid ? '（DK-' + from.uid + '）' : '') + (from?.peerId ? ' · peer ' + from.peerId : ''),
    '> 接收方：' + (me.name ?? state.identity.name ?? state.identity.peerId),
    '> 时间：' + new Date().toLocaleString('zh-CN'),
    '> 说明：本任务由 dsh-share 派发，正文前缀标注了发送者；执行前请先确认工作区租约归属。',
    '',
  ]
  return lines.join('\n')
}

function renderTaskMarkdown(state, task) {
  return '# ' + (task.title || '协作任务') + '\n\n' + taskHeaderLines(state, task.from) + '\n' + String(task.body || '') + '\n'
}

function saveTaskFile(state, task, overrideDir) {
  const dir = overrideDir ? join(resolve(overrideDir), TASK_DIRNAME, 'tasks') : taskDir(state)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, String(task.id) + '.md')
  writeFileSync(file, renderTaskMarkdown(state, task), 'utf8')
  return file
}

function taskView(task) {
  return {
    id: task.id,
    title: task.title,
    from: task.from ?? null,
    at: task.at ?? null,
    preview: String(task.body ?? '').slice(0, 160),
  }
}

async function dispatchTask(state, input, logger) {
  const title = String(input?.title ?? '').trim() || '协作任务'
  const body = String(input?.body ?? '')
  if (body.length > MAX_TASK_BODY) throw new Error('任务正文过长')
  const id = 'task-' + randomUUID().slice(0, 8)
  const payload = {
    id,
    title,
    body,
    from: { ...lanIdentity(state), at: Date.now() },
  }
  const result = await deliver(state, {
    peerId: input?.peerId ?? null,
    base: input?.url ? String(input.url).replace(/\/+$/, '') : null,
    route: '/dsh-share/api/task/receive',
    payload,
    timeoutMs: 8000,
    kind: 'task',
    id: id,
  })
  if (!result.ok && !result.queued) throw new Error('dispatch-failed: ' + (result.error ?? 'unreachable'))
  if (result.base) recordPeer(state, input?.peerId ?? null, result.base)
  logger?.info?.(`dsh-share 任务派发 → ${result.base ?? "(已入发件箱)"} (${id})`)
  return { id, title, target: result.base ?? null, queued: Boolean(result.queued), chars: body.length }
}

/* ───────────────────────── 入口 ───────────────────────── */

export function apply(ctx, config = {}) {
  const logger = ctx.logger?.('dsh-share')
  const identity = loadIdentity(logger)
  const state = createState(identity)
  state.secret = loadSecret()
  state.allowedDirs = new Set()

  syncDshProfile(ctx, state, logger).catch((error) => {
    logger?.warn?.('dsh-share: 启动同步 DSH 账号失败：' + String(error?.message ?? error))
  })

  registerTools(ctx, state)
  registerPlanTools(ctx, state)
  registerLeaseTools(ctx, state)
  try {
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
    const list = registry?.list ? registry.list() : []
    const first = Array.isArray(list) ? list.find((item) => item?.path) : null
    if (first?.path) state.defaultWorkspace = first.path
  } catch {
    /* 拿不到就退回 process.cwd() */
  }

  registerHttp(ctx, state, logger)
  startRendezvous(state, logger)
  try {
    if (state.settings?.lanDiscovery !== false) startPresence(state, logger)
    startAnnounce(state, logger)
  } catch {
    /* 发现失败不影响主流程 */
  }

  logger?.info?.(
    `dsh-share ${VERSION} 就绪 · peer ${identity.peerId} (${identity.name})${config?.debug ? ' · debug' : ''}`,
  )

  ctx.effect(() => () => {
    try {
      stopRendezvous(state)
    } catch {
      /* 忽略 */
    }
    state.group = null
    state.lease = null
  })
}
