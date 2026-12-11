'use strict';
/**
 * 免费模型清单的动态发现。
 *
 * 为什么需要：上游的免费池变动极快。OpenRouter 的 `:free` 模型几乎每月换一批，
 * 目录里写死的 slug 一旦下架，用户填了正确的 key 也只会看到
 * 「This model is unavailable for free」。所以这里直接问上游要当前清单，
 * 拿不到才退回 catalog.js 里的静态条目。
 */

const TTL = 10 * 60 * 1000; // 10 分钟内复用，避免每次探测都打上游
const cache = new Map();

/** OpenRouter 的 /api/v1/models：公开接口，不需要 key */
function mapOpenRouter(json) {
  const list = Array.isArray(json?.data) ? json.data : [];
  return list
    .filter((m) => typeof m.id === 'string' && /:free$/i.test(m.id))
    .filter((m) => m.id !== 'openrouter/auto')
    .map((m) => {
      const mods = m.architecture?.input_modalities || [];
      const params = m.supported_parameters || [];
      const tags = [];
      if (params.includes('tools')) tags.push('tools');
      if (params.includes('reasoning')) tags.push('reasoning');
      if (mods.includes('image') || mods.includes('video')) tags.push('vision');
      // 探测时优先挑轻的：名字里带这些小词的多半是小模型，出结果快
      if (/flash|lightning|mini|nano|lite|fast|small|1\.7b|3b/i.test(m.id)) tags.push('fast');
      return {
        id: m.id,
        label: m.name || m.id,
        ctx: Number(m.context_length || 0),
        tags
      };
    })
    .sort((a, b) => b.ctx - a.ctx || a.id.localeCompare(b.id));
}

const MAPPERS = { openrouter: mapOpenRouter };

/** 通用 OpenAI /models 结构（AMD Radeon 云等）：只取 chat 能用的条目 */
function mapOpenAIModels(json) {
  const NON_CHAT = /^(MinerU|OmniVoice|Clef$|d3$|d3-flash$)/i;
  const list = Array.isArray(json?.data) ? json.data : [];
  return list
    .filter((m) => typeof m.id === 'string' && m.id && !NON_CHAT.test(m.id))
    .map((m) => ({
      id: m.id,
      label: m.name || m.id,
      ctx: Number(m.context_length || m.context_window || 0),
      tags: []
    }));
}
MAPPERS.amd = mapOpenAIModels;

/**
 * 拉取某家供应商当前的免费模型。
 * 失败时返回上一次的缓存（没有就返回空数组），调用方保持原样即可。
 * provider.discoverAuth 为真时带上 Bearer（有些平台的 /models 需要鉴权）。
 */
async function discoverModels(provider, { force = false, timeoutMs = 8000, key = '' } = {}) {
  const mapper = MAPPERS[provider?.id];
  if (!provider?.discoverUrl || !mapper) return [];
  const hit = cache.get(provider.id);
  if (!force && hit && Date.now() - hit.at < TTL) return hit.models;

  const headers = { Accept: 'application/json' };
  if (provider.discoverAuth && key) headers.Authorization = `Bearer ${key}`;

  try {
    const res = await fetch(provider.discoverUrl, {
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return hit?.models || [];
    const models = mapper(await res.json());
    if (models.length) {
      cache.set(provider.id, { at: Date.now(), models });
      return models;
    }
    return hit?.models || [];
  } catch {
    return hit?.models || [];
  }
}

function clearCache(id) {
  if (id) cache.delete(id);
  else cache.clear();
}

module.exports = { discoverModels, clearCache };
