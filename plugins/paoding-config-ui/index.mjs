/**
 * paoding-config-ui — DSH Web 插件 (cordis)
 *
 * 把 dsh-paoding 可视化配置器整合进 DSH Web GUI（左侧栏全页配置，无独立服务端）：
 *   - Node 侧：注册 /api/paoding/* 前缀路由（state/models/workspaces/presets/
 *     version/upgrade/preview/apply/rescan/config/export/config/import/
 *     config/backups/config/restore +
 *     client.css 静态样式），经
 *     ./api-core.mjs 复用 tools/install.mjs 的检测与生成管线；workspaces 直连
 *     宿主 workspaceRegistry 服务（list / create，幂等）；presets 提供预设
 *     对象的 CRUD（列举 / 新增更新 / 删除工作区预设，全局 orchestrator 由启动
 *     自愈保障、拒绝删除）；version
 *     复用 tools/lib/version.mjs 的版本检测（npm registry 优先，npmmirror
 *     镜像、GitHub release 依次兜底）；upgrade 经 tools/lib/upgrade.mjs 完成
 *     一键升级（常规 profile spawn dsh 插件转发器；desktop profile 被 dsh CLI
 *     的 Electron 专属守卫硬拒，改在 profile 目录直跑 pnpm add 精确版本）。
 *     首装 / 升级后 preset 自动重生成（ensurePresetInstalled，等价
 *     install --auto 语义）在路由注册完成后异步触发，不阻塞启动。
 *   - Client 侧：lib/client.js 经宿主 sidebar.footer.action 键控槽在左侧栏
 *     底部（设置行上方）注册「庖丁配置」入口，点击后在会话中栏打开全页配置
 *     overlay（data-dsh-paoding-active）。
 *
 * 挂载（~/.dsh/cordis.patch.yml）:
 *   - id: paoding-config-ui
 *     name: dsh-paoding   # 指向 pnpm 装进 profile 的本包（与 cordis.patch.yml 一致）
 *
 * 借鉴 dsh-better-sidebar 的机制（详见其 docs/plans 与 AGENTS.md）：
 *   - 客户端 bundle 以 window.__ModuleLoader__.load({id, factory}) 注册，由
 *     dsh-client-modules 节点半扫描 dsh.client 声明并以 /plugins/<id>/client.js
 *     下发；bundle 的注册 id 必须等于包名（图行 id）。
 *   - 全页配置页不走宿主槽位：入口经 DOM 注入 + MutationObserver 自愈挂到
 *     侧栏（与 dsh-mnemon 同款 sidebar 模式），overlay 容器挂到会话中栏，
 *     打开态由 html[data-dsh-paoding-active] 驱动，与其它全页面板互斥。
 *   - 宿主路由自带信任围栏：/api/paoding 长于 /api 前缀，webserver 最长前缀
 *     优先会命中本插件而绕过 /api 网关的围栏，故在此复刻同一围栏语义
 *     （Host 回环或 webRuntime.trustedHosts，拒绝 cross-site 浏览器请求）。
 */
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getState, refreshState, isStateCacheStale, serializeState, installAssignments, resolveDshHome, discoverWorkspaceCandidates, ensurePresetInstalled, pluginVersion, exportConfigPayload, importConfigContent, restoreConfigSnapshot, listConfigSnapshots, slimStatsOf, listPresets, resolveWorkspacePathByPresetId, deleteWorkspacePreset } from './api-core.mjs'
import { collectModelRefs } from '../../tools/lib/health.mjs'
import { diffAssignments, loadConfig } from '../../tools/lib/config.mjs'
import { detectSkills } from '../../tools/lib/skills.mjs'
import { collectRuntimeFacts, detectHmrOf } from './runtime-inventory.mjs'
import { collectDelegationStats } from './stats-core.mjs'
import { getVersionInfo } from '../../tools/lib/version.mjs'
import { runUpgrade } from '../../tools/lib/upgrade.mjs'
import { errorPayload } from '../../tools/lib/errors.mjs'
import { assertRevisionFresh, currentConfigRevision, listConfigHistory, snapshotConfig } from '../../tools/lib/history.mjs'

export const name = 'paoding-config-ui'

// 挂载形态判定（version 路由的 layout 字段，供客户端确认框分流文案；不放进
// 共享的 version.mjs——CLI 不需要这个概念，路由层合并即可）：
//   dev       → 插件包根（本文件向上两级）含 .git，即开发检出、`dsh plugin
//               add link:<仓库绝对路径>` 直连本仓库；无法就地升级（upgrade
//               会拒绝并提示手动 dsh plugin add dsh-paoding@latest 切到
//               registry 版本）。
//   installed → registry 版本（插件通道 pnpm 安装进 profile），升级原地换版本。
const MOUNT_LAYOUT = existsSync(new URL('../../.git', import.meta.url)) ? 'dev' : 'installed'
// llm：宿主模型运行时服务（DSH ≥ 0.1.6 取代旧 apiProxy.llm）——models 路由
// 经 ctx.llm.listProviders() + listModels(provider) 取已注册的模型目录
//（设置页模型选择器同款目录，JSON-safe 纯对象；失败组在 failures 里，不抛错）。
// workspaceRegistry：宿主工作区注册表（list / resolveByPath / create）。
export const inject = ['webServer', 'llm', 'workspaceRegistry']

// ── 浏览器信任围栏（复刻 dsh-client-connection 的 /api 网关围栏语义，
//    参考 dsh-better-sidebar/src/trust-fence.ts，BSD-3-Clause 同源实现）──────

function header(headers, name) {
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

function parseAuthority(authority) {
  try { return new URL(`http://${authority}`) } catch { return undefined }
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127'
    && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

/** Host 头是否落在部署信任列表（精确 host:port 或裸 hostname）。 */
function isTrustedAuthority(hostUrl, trustedHosts) {
  return (trustedHosts ?? []).some((entry) => {
    const entryUrl = parseAuthority(entry)
    if (entryUrl === undefined) return false
    return entryUrl.port === ''
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/** DNS-rebinding / cross-site 防御（非认证）：Host 回环或受信 + 非 cross-site。 */
function isTrustedApiRequest(req, trustedHosts) {
  const host = header(req.headers, 'host')
  if (host === undefined) return false
  const hostUrl = parseAuthority(host)
  if (hostUrl === undefined) return false
  if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false
  if (header(req.headers, 'sec-fetch-site') === 'cross-site') return false
  const origin = header(req.headers, 'origin')
  if (origin === undefined) return true
  try { return new URL(origin).hostname === hostUrl.hostname } catch { return false }
}

/** Read a JSON request body (bounded). 失败错误带 statusCode（413/400），
 *  外层 catch 据此回对应状态码；客户端提前断开时 reject（Promise 已 settled
 *  则 reject 为 no-op，正常完成后的 close 事件同样无害）。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > 5 * 1024 * 1024) {
        const err = new Error('request body too large')
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        const err = new Error('invalid JSON body')
        err.statusCode = 400
        reject(err)
      }
    })
    req.on('error', reject)
    req.on('close', () => reject(new Error('request closed before body completed')))
    req.on('aborted', () => reject(new Error('request aborted')))
  })
}

function json(res, status, payload) {
  const text = JSON.stringify(payload, null, 2)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** 错误码统一回包：errorPayload 取 { status, code, error, ...extra }，状态码
 * 与响应体同源（单表驱动，见 tools/lib/errors.mjs）。extra 纯增量并入响应体
 *（如 warnings / currentRevision）。 */
function jsonError(res, code, values = {}, extra = {}) {
  const payload = errorPayload(code, values, extra)
  json(res, payload.status, payload)
}

// ── 对外错误信息脱敏（home 目录 / 插件安装根 → ~）───────────────────────────
// 错误原文（可能带本机绝对路径）只进日志；回给浏览器的 message 先过这里。

const SANITIZE_HOME_DIR = os.homedir()
const SANITIZE_PLUGIN_ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]+$/, '')

function sanitizeMessage(message) {
  let text = String(message ?? '')
  // 先长后短：安装根通常是 home 的子路径，先替换更具体的
  text = text.split(SANITIZE_PLUGIN_ROOT).join('~')
  text = text.split(SANITIZE_HOME_DIR).join('~')
  return text
}

// ── 首装 / 升级后 preset 自动重生成（启动钩子）──────────────────────────────

// 进程级防抖：每次插件 apply 至多触发一次自愈（防未来的热重载 / 多次 apply
// 重复跑全量检测 + 落盘）。
let presetEnsureStarted = false

/** 路由注册完成后异步触发 preset 自愈（不 await、不阻塞启动；结果只进日志）。
 *  isDisposed：dispose 探针——ensurePresetInstalled 在各 await 点后检查，
 *  插件卸载后在途的生成不再继续写盘。 */
function triggerPresetEnsure(ctx, isDisposed) {
  if (presetEnsureStarted) return
  presetEnsureStarted = true
  const generatorVersion = pluginVersion()
  // ensurePresetInstalled 自身绝不抛；.catch 只是防御性兜底。
  ensurePresetInstalled({ dshHome: resolveDshHome(), generatorVersion, shouldAbort: isDisposed })
    .then((r) => {
      if (r.installed) {
        ctx.logger?.info?.(
          `paoding-config-ui: orchestrator preset 已重生成（generator v${generatorVersion}，${r.reason}）`,
        )
      } else if (Array.isArray(r.backfilled) && r.backfilled.length > 0) {
        // 轨道迁移 / 声明行对账补写（preset 内容未重生成）：值得留一行轨迹，
        // 方便「升级 dsh 后主子代理消失」这类问题定位。
        ctx.logger?.info?.(`paoding-config-ui: ${r.reason ?? '预设声明行已补写'}（${r.backfilled.join('、')}）`)
      } else if (r.error) {
        // 失败复位防抖闩：下次 activate（热重载 / 重注册）可重试
        presetEnsureStarted = false
        ctx.logger?.warn?.(`paoding-config-ui: preset 自动生成失败（可在侧栏底部「庖丁配置」入口手动应用）: ${r.error}`)
      }
      // 版本轨道一致的常规跳过 / 纯标记格式升级不打日志：每次启动都刷一行纯噪音。
    })
    .catch((err) => {
      presetEnsureStarted = false
      ctx.logger?.warn?.('paoding-config-ui: preset 自动生成异常: ' + String(err?.message ?? err))
    })
}

// ── persistence 探测（可续子代理的前置条件，只喂面板警告，不拦 preview/apply）──
//
// DSH 的可续（continuable）子代理要求 host 同时提供 sessionPersistence 与
// sessionQuery 两个服务，缺一个委派就直接报 PERSISTENCE_UNAVAILABLE /
// CONTINUATION_UNAVAILABLE。此处做免 inject 的安全探测：cordis 的
// ctx.reflect.get(name, false) 读不到返回 undefined，也不触发 inject 护栏
//（ctx[name] 直取才会抛）；整个探测 try/catch 兜底，任何异常一律按「不可用」
// 处理——false 只影响面板警告文案的显隐。
function persistenceAvailableOf(ctx) {
  try {
    const reflect = ctx.reflect
    if (!reflect || typeof reflect.get !== 'function') return false
    return !!(reflect.get('sessionPersistence', false) && reflect.get('sessionQuery', false))
  } catch {
    return false
  }
}

/**
 * 工作区主目录读取（两代宿主兼容）：
 *   - dsh ≤0.3.x：Workspace 直接带 `path` 字符串；
 *   - dsh 0.4.0+（workspace 存储域 v3）：Workspace.path 移除，工作区改为拥有
 *     environment，主目录经 `ctx.workspaceRegistry.environments.mainDirectory(
 *     workspace.defaultEnvironmentId)` 读取（不存在的主目录会抛
 *     EnvironmentUnknownError，这里捕获返回 null）。
 * 返回 null 表示无法确定目录（调用方自行过滤/回落）。
 */
function workspaceMainDirectoryOf(registry, w) {
  if (typeof w?.path === 'string' && w.path !== '') return w.path
  const env = registry?.environments
  if (
    env &&
    typeof env.mainDirectory === 'function' &&
    typeof w?.defaultEnvironmentId === 'string' &&
    w.defaultEnvironmentId !== ''
  ) {
    try {
      const dir = env.mainDirectory(w.defaultEnvironmentId)
      return typeof dir === 'string' && dir !== '' ? dir : null
    } catch {
      return null
    }
  }
  return null
}

/** 面板 state 响应统一挂 persistenceAvailable（state / rescan 同一形状）。
 *  slim：工具面瘦身统计（total = 可用工具全集名数、main = 已保存配置下主 agent
 *  有效 allow 计数），按磁盘已保存配置算——state 是序列化视图（blocks 普通对象 /
 *  inventory 数组），slimStatsOf 两态通吃；无配置文件时 existing 为 null，按空
 *  目标字段算（main = restrict.mjs 基准白名单长度）。 */
function stateResponse(ctx, state) {
  return {
    ...state,
    persistenceAvailable: persistenceAvailableOf(ctx),
    slim: slimStatsOf(state, state.existing ?? {}),
    // 配置版本链当前 revision（写路由的 baseRevision 比对基准；无历史 = 0）
    // 与近期快照（面板「历史」下拉直接可渲染，无需再拉清单页）。
    configRevision: currentConfigRevision(state.configFile),
    configHistory: listConfigHistory(state.configFile, { limit: 10 }),
  }
}

// ── state 读取共享 helper（「采集运行时事实 → 重刷 → 读缓存 →〔按需〕序列化」）──

// in-flight 去重：全量检测进行中时并发请求共用同一次采集（并发 GET state 只
// 跑一次检测，不重复重握手 MCP）。检测本身不抛（collectRuntimeFacts /
// refreshState 均自捕），promise 不会 reject。
let stateDetectInFlight = null

/**
 * 取原始 state（给生成管线 installAssignments / generateAndInstall 用的原始
 * state 通道：Set/Map/dstDir/yamlMod 原样，绝不能过 serializeState——JSON
 * 视图会丢 dstDir/yamlMod、Set→排序数组、Map→普通对象，喂进生成管线必炸
 * TypeError，apply/preview 一律 422；契约由 tests/api-apply.test.mjs 钉死）。
 * 缓存命中且配置文件 mtime 未变（外部 CLI / 手编改动检测）时直接返回缓存；
 * 否则（缓存缺失 / 已失效 / force）带实时运行时事实做一次全量检测再返回。
 * state 首刷 / rescan / apply 前后共三处走这一条路径（前两处再过序列化层）。
 */
async function rawStateWithRuntimeFacts(ctx, { force = false } = {}) {
  if (!force && !isStateCacheStale()) return getState()
  stateDetectInFlight ??= (async () => {
    const facts = await collectRuntimeFacts(ctx)
    await refreshState(facts)
  })()
  try {
    await stateDetectInFlight
  } finally {
    stateDetectInFlight = null
  }
  return getState()
}

/** 取面板 state（浏览器 JSON 视图）：原始 state 过 serializeState 的序列化层。 */
async function stateWithRuntimeFacts(ctx, { force = false } = {}) {
  return serializeState(await rawStateWithRuntimeFacts(ctx, { force }))
}

// apply in-flight 闸（模块级）：apply 落盘期间再来的 apply 直接 409，防并发写配置。
let applyInFlight = false

/**
 * 模型目录（面板 models 路由与 preview/apply 的模型体检共用同一份映射，防两处
 * 漂移）：ctx.llm（DSH ≥ 0.1.6 的宿主模型运行时）listProviders() 给已注册
 * 适配器的 provider 路由（{ id, ... }），listModels(provider) 给该路由的目录
 *（{ provider, id, name, ... }）。逐 provider 并发实调映射成客户端的 groups
 * 形状（group.id = provider 路由 id）；单路由失败隔离记入 failures 不抛错，
 * 与旧 apiProxy 时代的容错语义一致。ctx.llm 缺失（老宿主 / 测试假 ctx）时
 * listProviders 直接 TypeError，由调用方自捕降级。
 */
async function modelDirectoryOf(ctx) {
  const providers = ctx.llm.listProviders()
  const failures = []
  const results = await Promise.all((Array.isArray(providers) ? providers : []).map(async (provider) => {
    const id = provider && typeof provider.id === 'string' ? provider.id : null
    if (!id) return null
    try {
      const models = await ctx.llm.listModels(id)
      return {
        id,
        name: provider.name || provider.displayName || id,
        models: (Array.isArray(models) ? models : [])
          .filter((m) => m && typeof m.id === 'string' && m.id !== '')
          .map((m) => ({ id: m.id, name: m.name || m.id })),
      }
    } catch (err) {
      failures.push(`${id}: ${err.message}`)
      return null
    }
  }))
  return { groups: results.filter(Boolean), failures }
}

/**
 * 工作区预设写侧公共流程（POST presets / PUT presets/<id> 共用，模块级以便
 * 复用同一把闸）：与 apply 路由完全同款 —— in-flight 闸防并发写盘、原始 state
 * 喂生成管线（serializeState 视图会炸 TypeError，契约见 tests/api-apply.test.mjs）、
 * 按需取模型目录做体检、落盘后强制重刷缓存（best-effort，失败只 warn）。
 * withCreated：POST 需要回 created（以进 installAssignments 前的
 * state.existing?.workspaces 判断该工作区键是否已存在）；PUT 一律视作更新，
 * 不回该键。生成失败按 apply 同款 422（err.warnings 透传体检结果）。
 */
async function writeWorkspacePreset(ctx, res, { workspacePath, assignments, withCreated, baseRevision = undefined }) {
  if (applyInFlight) {
    jsonError(res, 'apply_in_flight')
    return
  }
  applyInFlight = true
  try {
    const s = await rawStateWithRuntimeFacts(ctx)
    const created = withCreated
      ? !(s.existing?.workspaces && Object.prototype.hasOwnProperty.call(s.existing.workspaces, workspacePath))
      : undefined
    // 模型目录按需取（unknown_model 体检的比对名单），口径与 apply 一致：
    // assignments 里没有任何角色专用模型时不做目录发现，拿不到传 null。
    let models = null
    if (collectModelRefs(assignments).length > 0) {
      try {
        models = (await modelDirectoryOf(ctx)).groups
      } catch {
        models = null
      }
    }
    try {
      // 写盘前：CAS 护栏（baseRevision 与磁盘不一致 → 409 config_stale）+
      // 版本链快照（origin=panel-workspace；替代旧 bak 轮换，见 history.mjs）。
      // 复用函数入口取的 s（落盘前 state 已新鲜）；CAS 在 in-flight 闸内，
      // 快照紧贴写盘，窗口最小。
      assertRevisionFresh(s.configFile, baseRevision)
      snapshotConfig(s.configFile, 'panel-workspace', workspacePath)
      const result = installAssignments(s, assignments, {
        dryRun: false,
        saveConfigOnWrite: true,
        workspacePath,
        models,
      })
      // 落盘后强制重刷状态缓存（同 apply：否则浏览器刷新读到应用前的快照）；
      // best-effort，刷新失败不影响已成功的落盘结果。
      try {
        await rawStateWithRuntimeFacts(ctx, { force: true })
      } catch (err) {
        ctx.logger?.warn?.('paoding-config-ui: post-apply state refresh failed: ' + String(err?.message ?? err))
      }
      json(res, 200, {
        wrote: result.wrote,
        staleNote: result.staleNote,
        roleResults: result.roleResults,
        text: result.text,
        // 本次落点随 workspacePath：orchestrator（全局更新）或 orchestrator-<slug>。
        presetId: result.presetId,
        configFile: s.configFile,
        warnings: result.warnings,
        ...(withCreated ? { created } : {}),
        workspace: workspacePath,
        // 写盘后版本链最新编号（客户端就地更新 baseRevision，无需重拉 state）。
        revision: currentConfigRevision(s.configFile),
      })
    } catch (err) {
      jsonError(res, 'generation_failed', { message: err.message }, {
        ...(Array.isArray(err?.warnings) ? { warnings: err.warnings } : {}),
        })
    }
  } finally {
    applyInFlight = false
  }
}

// —— 宿主热切换竞态兜底 ————————————————————————————————————————————
// dsh 0.1.7-rc.2 / 0.2.0-rc.x 插件列表「禁用→启用」会重建条目纤维：新 apply()
// 先执行，旧 incarnation 的路由注销走异步结算，注册瞬间旧路由常仍在表里，
// webServer.register 对同 (kind, path) 一律抛 duplicate（组合层契约）。
// 兜底：只对 duplicate prefix route 这一种错误短重试，等旧注销落地；其余
// 错误原样抛出，真组合冲突不掩盖。宿主修复后此段可整体移除。
const DUPLICATE_PREFIX_ROUTE_RE = /^webserver: duplicate prefix route "/

/** 带兜底重试的路由注册：仅对 duplicate prefix route 错误重试，其余立即抛出。 */
export async function registerPrefixRouteWithRetry (webServer, route, { attempts = 8, delayMs = 30 } = {}) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return webServer.register(route)
    } catch (err) {
      if (!DUPLICATE_PREFIX_ROUTE_RE.test(String(err?.message ?? ''))) throw err
      lastError = err
      if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
  throw lastError
}

export async function apply(ctx) {
  const { webServer } = ctx
  // dispose 探针：插件卸载后，在途异步任务（preset 自愈）不得再写盘。
  let disposed = false
  // webRuntime 由 dsh-web-app 的 web-runtime 行提供；非 web 部署下缺失时退化为
  // 仅回环信任（每次请求读实时值，trustedHosts 变化无需重启插件）。读取自捕：
  // 围栏检查不能以 unhandled rejection 收场（读不到按空信任表继续）。
  const trustedHostsOf = () => {
    try { return ctx.get('webRuntime')?.trustedHosts ?? [] } catch { return [] }
  }

  const disposer = await registerPrefixRouteWithRetry(webServer, {
    kind: 'prefix',
    path: '/api/paoding',
    handler: async (req, res) => {
      if (!isTrustedApiRequest(req, trustedHostsOf())) {
        jsonError(res, 'forbidden')
        return
      }
      const url = new URL(req.url, 'http://dsh.internal')
      const route = url.pathname.replace(/^\/api\/paoding\/?/, '')

      try {
        // ── 静态样式：面板 CSS 正文（lib/base.css）─────────────────────────
        // 客户端 mountCss 只注入 <link href="/api/paoding/client.css">，正文
        // 由此按请求现读——改 base.css 无需重启插件，GUI 刷新即生效（响应带
        // no-cache）。落在同前缀信任围栏内（上方 isTrustedApiRequest 已把关）。
        if (route === 'client.css' && req.method === 'GET') {
          try {
            const css = await readFile(new URL('./lib/base.css', import.meta.url), 'utf8')
            res.writeHead(200, {
              'content-type': 'text/css; charset=utf-8',
              'content-length': Buffer.byteLength(css),
              'cache-control': 'no-cache',
            })
            res.end(css)
          } catch (err) {
            ctx.logger?.warn?.('paoding-config-ui: client.css read failed: ' + String(err?.message ?? err))
            json(res, 500, { error: sanitizeMessage(`client.css unavailable: ${err.message}`) })
          }
          return
        }

        if (route === 'state' && req.method === 'GET') {
          // 缓存命中且配置文件 mtime 未变直接返回；缓存缺失 / 外部（CLI/手编）
          // 改过配置时带实时运行时事实做一次全量检测（成本同旧版首次 GET）。
          // 运行时注册表只在 DSH 重启/插件启停时变化，没必要每次打开面板都重
          // 握手 MCP；mtime 对账保证外部改动不视而不见。并发请求共用同一次
          // 检测（stateWithRuntimeFacts 去重）。响应附带 persistenceAvailable
          //（sessionPersistence + sessionQuery 双服务在场的免 inject 探测，
          // 面板据此显隐可续模式的警告；缺失只警告，preview/apply 不拦截）。
          json(res, 200, stateResponse(ctx, await stateWithRuntimeFacts(ctx)))
          return
        }

        if (route === 'stats' && req.method === 'GET') {
          // 委派效果统计（GET stats?days=30&project=<slug>）：宿主
          // sessionPersistence 服务逐会话冷读抽摘要聚合（A 路，见
          // stats-core.mjs 文件头——服务面、slug 口径、mtime 预过滤与失败判据
          // 的实测证据都在那里）。服务经 ctx.reflect 软探测（绝不进 inject 数
          // 组：硬注入会让缺服务的老宿主在挂载时就炸），拿不到回 { ok:false,
          // reason:'persistence-unavailable' }，客户端整卡不渲染。project
          // 缺省 = 当前面板项目（cwd → projectKey 换算），该 slug 零委派记录
          // 时核心层自动回落全项目聚合（响应 project='all'，面板标题标注
          // 「全部项目」；desktop 宿主进程 cwd 停在 profile 目录、换算 slug
          // 恒无会话，靠这一步救回卡片），显式传 project 不回落；days 缺省 30
          // 上限 365；project 非法在核心层抛 422（外层 catch 统一回 { error }）。
          // 路由注册在既有 /api/paoding 前缀下，上方信任围栏自动覆盖本路由。
          json(res, 200, await collectDelegationStats(ctx, {
            project: url.searchParams.get('project') ?? undefined,
            days: url.searchParams.get('days') ?? undefined,
          }))
          return
        }

        if (route === 'models' && req.method === 'GET') {
          // 模型目录：DSH 设置页模型选择器同款目录（deepseek-official 三模型、
          // pi-ai 各路由等），JSON-safe 纯对象。与 state 缓存无关，每次实调——
          // 目录发现可能稍慢，属正常。失败组在 failures 里，不抛错；这里自捕
          // 一层，保证错误也走 { ok: false, error } 形状（外层 catch 是 { error }）。
          try {
            const { groups, failures } = await modelDirectoryOf(ctx)
            json(res, 200, { ok: true, groups, failures })
          } catch (err) {
            json(res, 500, { ok: false, error: err.message })
          }
          return
        }

        if (route === 'workspaces' && req.method === 'GET') {
          // 按工作区拉技能（?skills=1&path=<urlencoded 绝对路径>）：技能扫描
          // 不跟随 GUI 进程启动目录后，客户端工作区视角的技能网格由此取数——
          // 用户级两根恒扫（detectSkills(dshHome, null)），项目级两根按 path
          // 显式追加；projectSkills = 全集里不在用户级的部分（该项目根独有）。
          // path 缺失 / 空值 422；目录不存在不报错——detectSkills 自己跳过
          // 缺失根，项目集自然为空。下方无参 / discover 分支行为不动。
          if (url.searchParams.get('skills') === '1') {
            const wsPath = url.searchParams.get('path')
            if (typeof wsPath !== 'string' || wsPath.trim() === '') {
              jsonError(res, 'workspace_path_missing', { where: 'query.path' })
              return
            }
            const dshHome = resolveDshHome()
            const userSkills = detectSkills(dshHome, null)
            const all = detectSkills(dshHome, wsPath)
            const userSet = new Set(userSkills)
            const projectSkills = all.filter((s) => !userSet.has(s))
            json(res, 200, { ok: true, skills: all, projectSkills })
            return
          }
          // 候选发现（?discover=1）：给「添加工作区」组合框供候选——扫已知工作区
          // 路径的父目录与 home 一层里带项目标记（.git / .codegraph / package.json）
          // 的目录，已在注册表 / 配置里的不再建议。两路数据源都允许失败：宿主注册
          // 表拉不到就当空注册表继续扫，配置键取 getState() 失败也按空数组继续，
          // discovery 不因此 5xx；只有扫描本身出错才 500（客户端届时静默降级纯手输）。
          if (url.searchParams.get('discover') === '1') {
            let registryPaths = []
            try {
              // workspaceRegistry.list() 同步返回注册表实体；主目录两代兼容读取
              // （≤0.3.x 直接 w.path；0.4.0+ 走 environments.mainDirectory）
              registryPaths = ctx.workspaceRegistry.list()
                .map((w) => workspaceMainDirectoryOf(ctx.workspaceRegistry, w))
                .filter(Boolean)
            } catch { /* 注册表不可用：按空名单继续发现 */ }
            let configPaths = []
            try {
              const s = await getState()
              configPaths = Object.keys((s.existing && s.existing.workspaces) || {})
            } catch { /* 状态缓存不可用：按无配置工作区继续 */ }
            try {
              json(res, 200, { ok: true, items: discoverWorkspaceCandidates({ registryPaths, configPaths }) })
            } catch (err) {
              json(res, 500, { ok: false, error: err.message })
            }
            return
          }
          // 工作区列表：宿主 workspaceRegistry（同步 list），精简成 UI 需要的
          // { workspaceId, path, title, sessionCount }。失败 500 + ok:false
          //（客户端 api 助手对非 2xx 一律 throw，面板据此降级为只用配置文件里
          // 的工作区键，不阻塞使用）。
          try {
            const items = ctx.workspaceRegistry.list()
            json(res, 200, {
              ok: true,
              items: items.map((w) => ({
                workspaceId: w?.id,
                path: workspaceMainDirectoryOf(ctx.workspaceRegistry, w),
                title: w?.title ?? null,
                sessionCount: Array.isArray(w?.sessionIds) ? w.sessionIds.length : 0,
              })),
            })
          } catch (err) {
            json(res, 500, { ok: false, error: err.message })
          }
          return
        }

        if (route === 'workspaces' && req.method === 'POST') {
          // 注册工作区（宿主 workspace.create 幂等：已注册原样返回 created:false）。
          // 只收非空字符串路径；创建成功后把归一后的 path/title 回给客户端，
          // UI 直接切到该工作区。
          const body = await readBody(req)
          const wsPath = typeof body.path === 'string' ? body.path.trim() : ''
          if (wsPath === '') {
            jsonError(res, 'workspace_path_missing', { where: 'body.path' })
            return
          }
          // 存在预检：调宿主 create 之前先确认路径真实存在且是目录——坏路径
          // 不必劳宿主一趟（create 幂等语义也可能把不存在的路径照单全收），
          // 这里一句中文报错直给客户端，落 wsAddErr 展示。
          let wsStat = null
          try { wsStat = statSync(wsPath) } catch { /* 不存在：stat 抛错，落到下方 422 */ }
          if (!wsStat || !wsStat.isDirectory()) {
            jsonError(res, 'workspace_not_dir', { path: wsPath })
            return
          }
          try {
            // 与宿主 WorkspaceCommands.create 同款幂等语义：先 resolveByPath
            // 查重，已注册原样返回 created:false，否则 create 新建。
            const existing = await ctx.workspaceRegistry.resolveByPath(wsPath)
            const workspace = existing !== undefined ? existing : await ctx.workspaceRegistry.create(wsPath)
            json(res, 200, {
              ok: true,
              // path 以宿主返回的归一路径为准；title 宿主会兜底成 basename。
              workspace: {
                path: workspaceMainDirectoryOf(ctx.workspaceRegistry, workspace) ?? path.normalize(path.resolve(wsPath)),
                title: typeof workspace.title === 'string' && workspace.title !== '' ? workspace.title : null,
              },
              created: existing === undefined,
            })
          } catch (err) {
            json(res, 500, { ok: false, error: err.message })
          }
          return
        }

        if (route === 'rescan' && req.method === 'POST') {
          // 重新检测 = 无视缓存强制带实时运行时事实重刷一次再返回
          //（getState 不再自己重刷；与其他请求并发时共用同一次检测）。
          // 与 state 同款挂 persistenceAvailable，客户端 setData 两处同形状。
          json(res, 200, stateResponse(ctx, await stateWithRuntimeFacts(ctx, { force: true })))
          return
        }

        if ((route === 'preview' || route === 'apply') && req.method === 'POST') {
          const body = await readBody(req)
          const dryRun = route === 'preview'
          // apply in-flight 闸（预览无写副作用不受限）：落盘期间重复 apply 直接
          // 409，防并发写配置文件。
          if (!dryRun && applyInFlight) {
            jsonError(res, 'apply_in_flight')
            return
          }
          if (!dryRun) applyInFlight = true
          try {
            // 可选工作区定位：body.workspace 非空字符串时归一成绝对路径，为该
            // 工作区生成独立 preset（orchestrator-<slug>）并把条目并进配置
            // workspaces 段；缺省 / null = 全局（现状行为）。
            const rawWorkspace = typeof body.workspace === 'string' ? body.workspace.trim() : ''
            const workspacePath = rawWorkspace === '' ? null : path.normalize(path.resolve(rawWorkspace))
            // 工作区预检：与 POST /workspaces 同款 statSync+isDirectory——坏路径
            // 不劳生成管线一趟，直接 422。
            if (workspacePath !== null) {
              let wsStat = null
              try { wsStat = statSync(workspacePath) } catch { /* 不存在：stat 抛错，落到下方 422 */ }
              if (!wsStat || !wsStat.isDirectory()) {
                jsonError(res, 'workspace_not_dir', { path: rawWorkspace })
                return
              }
            }
            // 落盘前确保基于新鲜 state：外部（CLI/手编）改过配置时按 mtime 作废
            // 缓存重读（带运行时事实），防止陈旧 existing 覆盖丢失外部修改
            //（generateAndInstall 只护 workspaces 段，其余以传入 state 为准）。
            // 必须走原始 state 通道（Set/Map/dstDir/yamlMod 齐全）——序列化视图
            // 喂生成管线会炸 TypeError（契约由 tests/api-apply.test.mjs 钉死）。
            const s = await rawStateWithRuntimeFacts(ctx)
            // 模型目录按需取（unknown_model 体检的比对名单）：配置里没有任何
            // 角色专用模型时不做目录发现（发现可能稍慢，别拖慢每次预览）；
            // 拿不到（老宿主无 ctx.llm / 全路由失败）传 null，体检自动跳过该项。
            let models = null
            if (collectModelRefs(body.assignments).length > 0) {
              try {
                models = (await modelDirectoryOf(ctx)).groups
              } catch {
                models = null
              }
            }
            try {
              // diff 旧值先读：apply 的落盘会覆盖磁盘配置，改前这一读才拿得到
              // 磁盘真实内容（preview 不落盘，先后等价，统一走改前口径）。生成
              // 管线随后对同一文件做同样的 loadConfig 护栏，解析失败同样 422。
              const diskAssignments = loadConfig(s.configFile, s.yamlMod)
              // 写盘前：CAS 护栏（body.baseRevision 与磁盘版本链不一致 → 409
              // config_stale；缺省不比较，老客户端零变化）+ 版本链快照
              //（origin=panel-apply / panel-apply-workspace）。预览不落盘，
              // 不 CAS 不快照。
              if (!dryRun) {
                assertRevisionFresh(s.configFile, body.baseRevision)
                snapshotConfig(s.configFile, workspacePath === null ? 'panel-apply' : 'panel-apply-workspace', workspacePath)
              }
              const result = installAssignments(s, body.assignments, {
                dryRun,
                saveConfigOnWrite: !dryRun,
                workspacePath,
                models,
              })
              // apply 落盘后必须重刷状态缓存：stateCache 仍是应用前的快照（existing
              // 还是旧 config 的 roles），浏览器刷新读到的就是它——角色专用模型 /
              // 显示名等会“看起来保存丢失、回落默认”。这里强制带运行时事实重刷；
              // best-effort：刷新失败不影响 apply 已成功的落盘结果（缓存仍标失效，
              // 下次 GET state 会带事实重建）。
              if (!dryRun && result.wrote) {
                try {
                  // 返回值本就丢弃：原始通道即可，白做一次序列化毫无意义。
                  await rawStateWithRuntimeFacts(ctx, { force: true })
                } catch (err) {
                  ctx.logger?.warn?.('paoding-config-ui: post-apply state refresh failed: ' + String(err?.message ?? err))
                }
              }
              json(res, 200, {
                dryRun,
                wrote: result.wrote,
                staleNote: result.staleNote,
                roleResults: result.roleResults,
                text: result.text,
                // 本次落点：全局 orchestrator 或工作区专属 orchestrator-<slug>。
                presetId: result.presetId,
                configFile: s.configFile,
                // 结构化体检结果（tools/lib/health.mjs）：未挂载工具 / 零工具角色 /
                // 未知模型 / 预设漂移 / 生成期告警。纯增量字段，客户端批次负责渲染。
                warnings: result.warnings,
                // 本次提交相对磁盘现配置的差分（tools/lib/config.mjs 的纯结构化
                // 结果，零文案，客户端 i18n 渲染）与工具面瘦身统计（total = 可用
                // 工具全集，main = 本次提交下主 agent 有效 allow 计数）。均为纯
                // 增量字段。
                diff: diffAssignments(diskAssignments, body.assignments),
                slim: slimStatsOf(s, body.assignments),
                // 写盘后版本链最新编号（客户端就地更新 baseRevision）。预览
                //（未写盘）也回当前值，语义统一为「响应时刻的 revision」。
                revision: currentConfigRevision(s.configFile),
              })
            } catch (err) {
              // 422 保持既有 { error } 形状；体检结果（如零工具角色的可读说明）
              // 挂在 error.warnings 上时一并透传（同样纯增量）。
              jsonError(res, 'generation_failed', { message: err.message }, {
                ...(Array.isArray(err?.warnings) ? { warnings: err.warnings } : {}),
              })
            }
          } finally {
            if (!dryRun) applyInFlight = false
          }
          return
        }

        if (route === 'config/export' && req.method === 'GET') {
          // 导出配置：配置文件原文（不存在时回落基础模板文本，同首装自愈写入
          // 的内容，见 exportConfigPayload）。只读不写、不碰 state 缓存；失败
          // 走外层 catch（500 + 脱敏 message）。
          json(res, 200, await exportConfigPayload())
          return
        }

        if (route === 'config/import' && req.method === 'POST') {
          // 导入配置 = 用提交文本整体覆盖配置文件（含 workspaces 段——工作区
          // 条目随整份文件一起被替换，客户端确认文案里已明说）。与 apply 共用
          // 同一把 in-flight 闸：apply 落盘期间导入 409，导入落盘期间 apply 409，
          // 防两条写盘路径并发交错。空文本先拦（语义是「没选内容」，不该报成
          // 「顶层不是映射」）；解析不合法由 importConfigContent 抛 422（外层
          // catch 按 statusCode 回 { error }，不写盘）。
          const body = await readBody(req)
          const content = typeof body.content === 'string' ? body.content : ''
          if (content.trim() === '') {
            jsonError(res, 'config_text_missing')
            return
          }
          if (applyInFlight) {
            jsonError(res, 'apply_in_flight')
            return
          }
          applyInFlight = true
          try {
            json(res, 200, await importConfigContent(content, { baseRevision: body.baseRevision }))
          } finally {
            applyInFlight = false
          }
          return
        }

        if (route === 'config/backups' && req.method === 'GET') {
          // 快照清单（新→旧）：版本链 entries（{ revision, file, origin, at, size }[]）
          // + 旧 .bak 轮换备份（legacyBackups，兼容展示与回滚）。纯读不写；
          // file 恒为 basename（回滚路由只认配置目录内的名字，防路径穿越）。
          json(res, 200, { ok: true, ...listConfigSnapshots() })
          return
        }

        if (route === 'config/restore' && req.method === 'POST') {
          // 回滚配置：body { revision }（版本链编号，新形态）或 { file }（旧
          // 「配置文件名.bak-1/2/3」，兼容），可选 baseRevision 走 CAS。与
          // apply / import 共用同一把 in-flight 闸（写盘路径防并发交错）。核心
          // 函数（restoreConfigSnapshot）先 loadConfig 验证快照可解析（坏快照
          // 422 / 不存在 404 / CAS 过期 409，statusCode + code 由外层 catch 回
          // 包，不写盘），再把「当前配置」快照进版本链（origin=restore）后整
          // 文件回写；mtime 变化令 state 缓存按既有对账自动失效。
          const body = await readBody(req)
          if (applyInFlight) {
            jsonError(res, 'apply_in_flight')
            return
          }
          applyInFlight = true
          try {
            json(res, 200, await restoreConfigSnapshot({
              file: typeof body.file === 'string' ? body.file : '',
              revision: Number.isInteger(body.revision) ? body.revision : null,
              baseRevision: body.baseRevision,
            }))
          } finally {
            applyInFlight = false
          }
          return
        }

        if (route === 'version' && req.method === 'GET') {
          // 版本提示：npm registry 优先，npmmirror / GitHub 依次兜底（version.mjs，
          // 带 1 小时内存缓存，命中不发外网请求）。绝不 5xx——检测失败也回
          // 200 + error 字段，面板据此静默降级（不打扰使用）。timeoutMs 3000：
          // 检测只是锦上添花，不值得让面板等更久。layout 告知客户端挂载形态
          //（升级确认框按此分流警示文案），见 MOUNT_LAYOUT 注释。
          // hotReloadable：宿主插件清单里有启用的 dsh-hmr 插件行（0.2.1+ web/
          // desktop 默认）→ 升级后刷新页面即生效，确认框 / 成功 note 换
          // 「刷新即生效」文案；探测失败 / 非 web 部署拿不到运行时 → false，
          // 回落「需重启 DSH」文案。永不抛出（detectHmrOf 自捕）。
          json(res, 200, {
            ...(await getVersionInfo({ timeoutMs: 3000 })),
            layout: MOUNT_LAYOUT,
            hotReloadable: detectHmrOf(ctx),
          })
          return
        }

        if (route === 'upgrade' && req.method === 'POST') {
          // 一键升级：spawn `dsh plugin --profile <name> update dsh-paoding`
          // 原地换版本（编排、profile 探测与互斥在 tools/lib/upgrade.mjs）。
          // ① 双保险：先取缓存内的版本信息，已无新版（按钮不该出现——竞态或
          //    误触 POST）就直接报最新，绝不无谓拉起子进程。
          const info = await getVersionInfo({ timeoutMs: 3000 })
          if (!info.updateAvailable) {
            json(res, 200, { ok: true, upToDate: true, current: info.current })
            return
          }
          // ② 真正执行：升级只换 profile 里的插件包本体，本进程代码不变、不越
          //    俎代庖；DSH_HOME 经环境继承给 dsh 子进程自行解析。
          const result = await runUpgrade()
          // 失败用 500 而非 apply 的 422：升级失败不是「提交的配置不合法」，
          // 而是环境/网络问题（pnpm 权限、断网、超时）；且客户端 api 助手
          // 对非 2xx 一律 throw 走 catch 醒目展示（这正是失败该有的观感），
          // 200 + ok:false 反而容易被当成成功静默掉。restartRequired 只在真
          // 的换了版本时为 true（upToDate / 失败都谈不上「需重启生效」）。
          // message：成功换版后的生效说明，客户端直接展示在更新卡。
          json(res, result.ok ? 200 : 500, {
            ...result,
            restartRequired: result.ok === true && result.upToDate !== true,
            ...(result.ok === true && result.upToDate !== true
              ? { message: `已升级到 v${result.version}，重启 DSH 后新版本生效（preset 会自动按新版重生成）` }
              : {}),
          })
          return
        }

        // ── 预设 CRUD（presets 路由族）──────────────────────────────────────
        // 把「预设对象」的生命周期开放给 API（服务端核心在 api-core.mjs）：
        //   GET    presets        列举：全局 orchestrator 恒在首位 + 配置
        //                         workspaces 段的各工作区预设（只读）。
        //   POST   presets        新增（或幂等更新）工作区预设 = apply 带
        //                         workspace 的幂等包装：同一生成管线落
        //                         orchestrator-<slug> 并把条目并进配置
        //                         workspaces 段，响应多带 created / workspace。
        //   PUT    presets/<id>   更新既有预设（orchestrator = 全局，等价
        //                         apply 不带 workspace；orchestrator-<slug>
        //                         = 反查到的工作区）。
        //   DELETE presets/<id>   删工作区预设 = 配置条目 + preset 目录产物 +
        //                         声明行三位一体清理；全局 orchestrator 由
        //                         插件启动自愈保障，删除一律 403 拒绝。
        // 写侧三条（POST/PUT/DELETE）与 apply 共用同一把 in-flight 闸：任一
        // 落盘路径进行中，其余写请求一律 409，防并发交错写配置。方法不符的
        // 路径不命中以下分支，落到底部 404 兜底（与既有路由一致）。
        if (route === 'presets' && req.method === 'GET') {
          // 列举只读：serializeState 后的浏览器视图即可（existing /
          // installedPresets / workspaceMeta 齐全，见 listPresets）。
          json(res, 200, { ok: true, presets: listPresets(await stateWithRuntimeFacts(ctx)) })
          return
        }

        if (route === 'presets' && req.method === 'POST') {
          // 新增 / 幂等更新工作区预设。校验先行（不占闸）：assignments 非空
          // 对象、workspace 归一为绝对路径且 statSync 预检是目录（文案与
          // POST /workspaces / apply 的工作区预检同款）。
          const body = await readBody(req)
          const assignments = body.assignments
          if (!assignments || typeof assignments !== 'object' || Array.isArray(assignments) || Object.keys(assignments).length === 0) {
            jsonError(res, 'assignments_missing')
            return
          }
          const rawWorkspace = typeof body.workspace === 'string' ? body.workspace.trim() : ''
          if (rawWorkspace === '') {
            jsonError(res, 'workspace_path_missing', { where: 'body.workspace' })
            return
          }
          let wsStat = null
          try { wsStat = statSync(rawWorkspace) } catch { /* 不存在：stat 抛错，落到下方 422 */ }
          if (!wsStat || !wsStat.isDirectory()) {
            jsonError(res, 'workspace_not_dir', { path: rawWorkspace })
            return
          }
          await writeWorkspacePreset(ctx, res, {
            workspacePath: path.normalize(path.resolve(rawWorkspace)),
            assignments,
            withCreated: true,
            baseRevision: body.baseRevision,
          })
          return
        }

        if (route.startsWith('presets/') && (req.method === 'PUT' || req.method === 'DELETE')) {
          const presetId = route.slice('presets/'.length)
          // 只认单层 id（presets/<id>）；空 id / 多层路径落底部 404 兜底。
          if (presetId !== '' && !presetId.includes('/')) {
            // 全局预设两态先行分流：更新 = 等价 apply 不带 workspace；删除
            // 语义不成立（启动自愈会装回来），403 直接拒绝。
            if (req.method === 'DELETE' && presetId === 'orchestrator') {
              jsonError(res, 'preset_delete_forbidden')
              return
            }
            // PUT 的 body 与校验先行（不占闸，与 POST 同款文案），校验过了再
            // 分流全局 / 工作区；DELETE 无 body。
            let assignments = null
            if (req.method === 'PUT') {
              const body = await readBody(req)
              assignments = body.assignments
              if (!assignments || typeof assignments !== 'object' || Array.isArray(assignments) || Object.keys(assignments).length === 0) {
                jsonError(res, 'assignments_missing')
                return
              }
            }
            if (presetId === 'orchestrator') {
              // 全局更新：workspacePath = null、无 created，其余与 POST 一致。
              await writeWorkspacePreset(ctx, res, { workspacePath: null, assignments, withCreated: false, baseRevision: body.baseRevision })
              return
            }
            // 工作区预设按 id 反查路径（原始 state 的 existing.workspaces 键集
            // 整组 assignSlugs，同 basename 的 hash 后缀才对得上）；此处读取
            // 在闸外（缓存命中近乎零成本），未知的 id 趁早 404，不必等闸。
            const s0 = await rawStateWithRuntimeFacts(ctx)
            const workspacePath = resolveWorkspacePathByPresetId(s0.existing, presetId)
            if (workspacePath === null) {
              jsonError(res, 'preset_not_found', { presetId })
              return
            }
            // 目录预检（配置里的路径可能已被外部删除），文案与 POST 同款。
            let wsStat = null
            try { wsStat = statSync(workspacePath) } catch { /* 不存在：落到下方 422 */ }
            if (!wsStat || !wsStat.isDirectory()) {
              jsonError(res, 'workspace_not_dir', { path: workspacePath })
              return
            }
            if (req.method === 'PUT') {
              await writeWorkspacePreset(ctx, res, { workspacePath, assignments, withCreated: false, baseRevision: body.baseRevision })
              return
            }
            // DELETE：核心清理在 deleteWorkspacePreset（配置重读护栏在函数
            // 内部），传原始 state 拿 yamlMod / dshHome / configFile。与写侧
            // 共用同一把闸；成功后显式重刷缓存（saveConfig 已改 mtime，理论
            // 上缓存自失效，重刷与 POST/PUT 对齐；best-effort）。
            if (applyInFlight) {
              jsonError(res, 'apply_in_flight')
              return
            }
            applyInFlight = true
            try {
              const removed = deleteWorkspacePreset(s0, workspacePath, { baseRevision: body.baseRevision })
              try {
                await rawStateWithRuntimeFacts(ctx, { force: true })
              } catch (err) {
                ctx.logger?.warn?.('paoding-config-ui: post-apply state refresh failed: ' + String(err?.message ?? err))
              }
              json(res, 200, { ok: true, ...removed, revision: currentConfigRevision(s0.configFile) })
            } finally {
              applyInFlight = false
            }
            return
          }
        }

        jsonError(res, 'route_not_found', { route: `${req.method} /api/paoding/${route}` })
      } catch (err) {
        // 错误原文（可能带本机绝对路径）留日志；对外 message 先脱敏（home /
        // 插件安装根 → ~）。readBody 的 413/400 带 statusCode，按其状态码回。
        ctx.logger?.warn?.('paoding-config-ui: request failed: ' + String(err?.message ?? err))
        json(res, Number.isInteger(err?.statusCode) ? err.statusCode : 500, { error: sanitizeMessage(err?.message ?? err), ...(err?.data ?? {}) })
      }
    },
  })

  ctx.logger?.info?.('paoding-config-ui: /api/paoding/* routes registered')
  // 路由就绪后异步触发首装 / 升级后 preset 自愈（不 await，不阻塞启动；
  // 结果只走日志，成败都不影响路由服务）。
  triggerPresetEnsure(ctx, () => disposed)
  // 包装宿主 disposer：先立 disposed 标志（在途 preset 自愈就此止步、不再
  // 写盘），再交给宿主注销路由。
  return () => {
    disposed = true
    disposer?.()
  }
}
