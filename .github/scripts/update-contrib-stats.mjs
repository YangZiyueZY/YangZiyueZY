#!/usr/bin/env node
/**
 * 汇总名下公开仓库里本人提交的代码行数，写入 assets/readme/contrib-stats.json。
 *
 * 数据来源（全部是 GitHub 公开 REST API）：
 *   1. GET /users/{login}/repos?type=owner
 *      —— 名下所有公开仓库（含 fork）。
 *   2. GET /repos/{owner}/{repo}/stats/contributors
 *      —— GitHub 按周汇总的贡献者统计：a=新增行数，d=删除行数，c=提交数。
 *
 * 口径：
 *   additions  本人提交里新增的行数
 *   deletions  本人提交里删除的行数
 *   changed    additions + deletions（改一行会同时计一次新增和删除）
 *   net        additions - deletions
 *
 * 环境变量：
 *   GITHUB_TOKEN  可选。带上后用更高的配额；Actions 里传 GITHUB_TOKEN。
 *   GITHUB_LOGIN  可选。GitHub 登录名，默认 YangZiyueZY。
 *   STATS_OUTPUT  可选。输出 JSON 路径，默认仓库内 assets/readme/contrib-stats.json。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.github.com';
const LOGIN = process.env.GITHUB_LOGIN || 'YangZiyueZY';
const TOKEN = process.env.GITHUB_TOKEN || '';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUTPUT = process.env.STATS_OUTPUT || resolve(ROOT, 'assets/readme/contrib-stats.json');
// 约每月留一次心跳提交：公开仓库连续 60 天无提交时，GitHub 会自动停用定时工作流。
const HEARTBEAT_MS = 25 * 24 * 60 * 60 * 1000;
const numberFormat = new Intl.NumberFormat('en-US');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(path) {
  const url = path.startsWith('http') ? path : API + path;
  let lastStatus = 0;
  for (let attempt = 0; attempt < 8; attempt++) {
    const response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'YangZiyueZY-contrib-stats',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
      },
    });
    lastStatus = response.status;
    if (response.status === 202) {
      // GitHub 正在后台现算贡献者统计，等一会儿再取。
      const waitMs = Math.min(2000 * (attempt + 1), 15000);
      console.log(`  … 统计还没算好（202），${waitMs / 1000}s 后重试：${url}`);
      await sleep(waitMs);
      continue;
    }
    if (response.status === 204 || response.status === 409) return null; // 空仓库 / 还没有可统计的内容
    if (response.ok) return response.json();
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new Error(`GitHub API ${response.status} ${url} ${detail}`);
  }
  throw new Error(`GitHub API 持续返回 ${lastStatus}（统计未就绪）：${url}`);
}

async function listOwnedPublicRepos() {
  const repos = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await api(`/users/${encodeURIComponent(LOGIN)}/repos?type=owner&per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error('仓库列表格式不对：' + JSON.stringify(batch).slice(0, 200));
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  return repos.filter((repo) =>
    !repo.private &&
    repo.owner && repo.owner.login && repo.owner.login.toLowerCase() === LOGIN.toLowerCase(),
  );
}

async function contributionsInRepo(repo) {
  const stats = await api(`/repos/${repo.full_name}/stats/contributors`);
  if (!Array.isArray(stats)) return { additions: 0, deletions: 0, commits: 0 };
  let additions = 0;
  let deletions = 0;
  let commits = 0;
  for (const contributor of stats) {
    if ((contributor.author?.login || '').toLowerCase() !== LOGIN.toLowerCase()) continue;
    for (const week of contributor.weeks || []) {
      additions += Number(week.a) || 0;
      deletions += Number(week.d) || 0;
      commits += Number(week.c) || 0;
    }
  }
  return { additions, deletions, commits };
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  console.log(`登录名：${LOGIN}${TOKEN ? '（已带 token）' : '（未带 token，用匿名配额）'}`);
  const repos = await listOwnedPublicRepos();
  console.log(`名下公开仓库：${repos.length} 个`);

  const rows = await mapLimit(repos, 3, async (repo) => {
    try {
      const row = await contributionsInRepo(repo);
      console.log(`  ${repo.full_name}: +${row.additions} -${row.deletions}（${row.commits} 次提交）`);
      return row;
    } catch (error) {
      throw new Error(`统计 ${repo.full_name} 失败：${error.message}。本次不写入，保留上一次的好数据。`);
    }
  });

  const sums = rows.reduce(
    (acc, row) => ({
      additions: acc.additions + row.additions,
      deletions: acc.deletions + row.deletions,
      commits: acc.commits + row.commits,
    }),
    { additions: 0, deletions: 0, commits: 0 },
  );
  const changed = sums.additions + sums.deletions;
  const net = sums.additions - sums.deletions;
  const now = new Date();

  let previous = null;
  try {
    previous = JSON.parse(await readFile(OUTPUT, 'utf8'));
  } catch {
    previous = null;
  }
  const unchanged = Boolean(previous) &&
    previous.additions === sums.additions &&
    previous.deletions === sums.deletions &&
    previous.changed === changed &&
    previous.net === net &&
    previous.commits === sums.commits &&
    previous.repos === repos.length;
  const lastChecked = previous?.checkedAt ? Date.parse(previous.checkedAt) : NaN;
  const heartbeatDue = !Number.isFinite(lastChecked) || now.getTime() - lastChecked >= HEARTBEAT_MS;
  if (unchanged && !heartbeatDue) {
    console.log('统计没有变化，跳过写入。');
    return;
  }

  const iso = now.toISOString();
  const payload = {
    login: LOGIN,
    repos: repos.length,
    commits: sums.commits,
    additions: sums.additions,
    deletions: sums.deletions,
    changed,
    net,
    additionsDisplay: `${numberFormat.format(sums.additions)} lines`,
    deletionsDisplay: `${numberFormat.format(sums.deletions)} lines`,
    changedDisplay: `${numberFormat.format(changed)} lines`,
    updatedAt: unchanged && previous.updatedAt ? previous.updatedAt : iso,
    checkedAt: iso,
  };
  await writeFile(OUTPUT, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`已写入 ${OUTPUT}`);
  console.log(`合计：新增 ${payload.additionsDisplay}，删除 ${payload.deletionsDisplay}，改动 ${payload.changedDisplay}，净增 ${numberFormat.format(net)} 行，${sums.commits} 次提交`);
}

main().catch((error) => {
  console.error('更新代码贡献统计失败：', error.message);
  process.exitCode = 1;
});
