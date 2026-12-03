/**
 * runtime/interactions.js
 * 互动影游确定性交互玩法组件底座（系统提供，请勿修改）
 *
 * 支持全部 8 类标准玩法：
 *   TIMED_CHOICE / CHOICE / CLICK / ACTION_ZONE / SEARCH (SCATTER & FLASHLIGHT) / HOLD / QTE_TAP / TIMING
 * 自动接入：
 *   - StoryEngine.evaluateOutcomes()（Flag 锁定态与中文解锁提示）
 *   - StoryEngine.startCountdown()（暂停自动冻结的紧迫倒计时条）
 *   - StoryEngine.applyStateTag()（搜证目标物幂等写入状态）
 * 主题可通过 CSS 变量覆盖：--ci-accent / --ci-ink / --ci-surface / --ci-danger
 */

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pickKey(outcomes, preferred, fallback) {
  for (const k of preferred) {
    const found = outcomes.find((o) => String(o.key).toUpperCase() === k);
    if (found) return found.key;
  }
  const nonTimeout = outcomes.find((o) => String(o.key).toUpperCase() !== 'TIMEOUT');
  return nonTimeout?.key || fallback || outcomes[0]?.key || 'A';
}

function seededPos(index, total) {
  const cols = Math.min(3, Math.max(2, Math.ceil(Math.sqrt(total))));
  const rows = Math.ceil(total / cols);
  const col = index % cols;
  const row = Math.floor(index / cols);
  const jitterX = ((index * 37) % 11) - 5;
  const jitterY = ((index * 53) % 9) - 4;
  const left = 14 + ((col + 0.5) / cols) * 72 + jitterX * 0.6;
  const top = 16 + ((row + 0.5) / rows) * 62 + jitterY * 0.6;
  return {
    left: Math.max(10, Math.min(82, left)),
    top: Math.max(14, Math.min(76, top)),
  };
}

/**
 * 在指定安全区容器内挂载标准互动玩法组件。
 * @param {{ container: HTMLElement, engine: any, clip: any, interaction: any, onResolve: (outcomeKey: string) => void }} opts
 * @returns {() => void} cleanup 函数
 */
export function mountInteraction({ container, engine, clip, interaction, onResolve }) {
  if (!container || !interaction) return () => {};

  const kind = String(interaction.kind || 'CHOICE').toUpperCase();
  const cfg = interaction.config || {};
  const evaluated = typeof engine?.evaluateOutcomes === 'function'
    ? engine.evaluateOutcomes(interaction)
    : (interaction.outcomes || []).map((o) => ({ ...o, unlocked: true, lockedReason: '' }));

  let settled = false;
  const cleanups = [];
  const finish = (outcomeKey) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (typeof onResolve === 'function') onResolve(outcomeKey);
  };

  const cleanup = () => {
    engine?.clearCountdown?.();
    for (const fn of cleanups) {
      try { fn(); } catch {}
    }
    cleanups.length = 0;
    container.innerHTML = '';
    container.classList.remove('ci-mounted');
  };

  container.classList.add('ci-mounted');
  container.innerHTML = `
    <div class="ci-shell ci-kind-${escapeHtml(kind.toLowerCase())}">
      <div class="ci-header">
        <div class="ci-prompt">${escapeHtml(interaction.prompt || '请做出你的抉择')}</div>
        ${interaction.timeoutSec ? `<div class="ci-timer"><div class="ci-timer-fill"></div><span class="ci-timer-text">${escapeHtml(interaction.timeoutSec)}s</span></div>` : ''}
      </div>
      <div class="ci-body"></div>
      <div class="ci-toast" aria-live="polite"></div>
    </div>
  `;

  const bodyEl = container.querySelector('.ci-body');
  const toastEl = container.querySelector('.ci-toast');
  const timerFill = container.querySelector('.ci-timer-fill');
  const timerText = container.querySelector('.ci-timer-text');

  let toastTimer = null;
  const showToast = (msg) => {
    if (!toastEl || !msg) return;
    toastEl.textContent = msg;
    toastEl.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 2200);
  };
  cleanups.push(() => { if (toastTimer) clearTimeout(toastTimer); });

  if (interaction.timeoutSec && typeof engine?.startCountdown === 'function') {
    const timeoutKey = pickKey(evaluated, ['TIMEOUT', 'FAIL'], 'TIMEOUT');
    engine.startCountdown(
      interaction.timeoutSec,
      (rem, total) => {
        const pct = total > 0 ? Math.max(0, Math.min(100, (rem / total) * 100)) : 0;
        if (timerFill) timerFill.style.width = `${pct.toFixed(1)}%`;
        if (timerText) timerText.textContent = `${Math.ceil(rem)}s`;
        if (timerFill && pct <= 30) timerFill.classList.add('is-urgent');
      },
      () => finish(timeoutKey)
    );
  }

  // 1. SEARCH 场景搜证（SCATTER 散落微光 / FLASHLIGHT 探照灯）
  if (kind === 'SEARCH' && Array.isArray(cfg.targets) && cfg.targets.length > 0) {
    const mode = String(cfg.searchMode || 'SCATTER').toUpperCase();
    const targets = cfg.targets.map((t, idx) => ({ ...t, _isTarget: true, _id: `t_${idx}` }));
    const decoys = (Array.isArray(cfg.decoys) ? cfg.decoys : []).map((d, idx) => ({ ...d, _isTarget: false, _id: `d_${idx}` }));
    const allItems = [...targets, ...decoys];
    const foundIds = new Set();

    bodyEl.innerHTML = `
      <div class="ci-search-status">线索进度：<strong class="ci-search-count">0 / ${targets.length}</strong></div>
      <div class="ci-search-field ${mode === 'FLASHLIGHT' ? 'is-flashlight' : ''}">
        ${allItems.map((it, idx) => {
          const pos = seededPos(idx, allItems.length);
          return `<button type="button" class="ci-hotspot" data-id="${it._id}" style="left:${pos.left}%;top:${pos.top}%">
            ${it.imageUrl ? `<img class="ci-hotspot-img" src="${escapeHtml(it.imageUrl)}" alt="${escapeHtml(it.name)}" />` : '<span class="ci-hotspot-dot"></span>'}
            <span class="ci-hotspot-label">${escapeHtml(it.name)}</span>
          </button>`;
        }).join('')}
        ${mode === 'FLASHLIGHT' ? '<div class="ci-flashlight-mask"></div>' : ''}
      </div>
    `;

    const fieldEl = bodyEl.querySelector('.ci-search-field');
    const countEl = bodyEl.querySelector('.ci-search-count');
    if (mode === 'FLASHLIGHT' && fieldEl) {
      const onMove = (ev) => {
        const rect = fieldEl.getBoundingClientRect();
        const pt = ev.touches?.[0] || ev;
        const x = ((pt.clientX - rect.left) / Math.max(1, rect.width)) * 100;
        const y = ((pt.clientY - rect.top) / Math.max(1, rect.height)) * 100;
        fieldEl.style.setProperty('--mx', `${x.toFixed(1)}%`);
        fieldEl.style.setProperty('--my', `${y.toFixed(1)}%`);
      };
      fieldEl.addEventListener('pointermove', onMove);
      fieldEl.addEventListener('touchmove', onMove, { passive: true });
      cleanups.push(() => {
        fieldEl.removeEventListener('pointermove', onMove);
        fieldEl.removeEventListener('touchmove', onMove);
      });
    }

    const foundKey = pickKey(evaluated, ['FOUND', 'SUCCESS'], evaluated[0]?.key);
    bodyEl.querySelectorAll('.ci-hotspot').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (settled) return;
        const id = btn.getAttribute('data-id');
        const item = allItems.find((x) => x._id === id);
        if (!item) return;
        if (item._isTarget) {
          if (foundIds.has(id)) return;
          foundIds.add(id);
          btn.classList.add('is-found');
          if (item.stateTag && typeof engine?.applyStateTag === 'function') {
            engine.applyStateTag(item.stateTag, `${clip?.id || 'clip'}:search:${id}`);
          }
          if (countEl) countEl.textContent = `${foundIds.size} / ${targets.length}`;
          showToast(item.feedback || `已发现：${item.name}`);
          if (foundIds.size >= targets.length) {
            setTimeout(() => finish(foundKey), 360);
          }
        } else {
          btn.classList.add('is-decoy');
          showToast(item.feedback || `检查了「${item.name}」，没有异常`);
        }
      });
    });
    return cleanup;
  }

  // 2. HOLD 长按蓄力
  if (kind === 'HOLD') {
    const holdMs = Math.max(600, Number(cfg.holdDurationMs || 1800));
    const allowRetry = cfg.allowRetry !== false;
    const okKey = pickKey(evaluated, ['SUCCESS', 'FOUND'], evaluated[0]?.key);
    const failKey = pickKey(evaluated, ['FAIL', 'TIMEOUT'], okKey);
    bodyEl.innerHTML = `
      <div class="ci-meter-wrap">
        <div class="ci-meter-track"><div class="ci-meter-fill"></div></div>
        <button type="button" class="ci-action-btn ci-hold-btn">按住不放</button>
      </div>
    `;
    const fillEl = bodyEl.querySelector('.ci-meter-fill');
    const holdBtn = bodyEl.querySelector('.ci-hold-btn');
    let holding = false;
    let progress = 0;
    let lastTs = performance.now();
    let rafId = null;

    const tick = (now) => {
      if (settled) return;
      const dt = now - lastTs;
      lastTs = now;
      if (!engine?.paused) {
        if (holding) progress = Math.min(1, progress + dt / holdMs);
        else progress = Math.max(0, progress - dt / (holdMs * 0.7));
      }
      if (fillEl) fillEl.style.width = `${(progress * 100).toFixed(1)}%`;
      if (progress >= 1) {
        finish(okKey);
        return;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    cleanups.push(() => { if (rafId) cancelAnimationFrame(rafId); });

    const startHold = (e) => { e.preventDefault(); holding = true; holdBtn.classList.add('is-active'); };
    const endHold = () => {
      if (!holding) return;
      holding = false;
      holdBtn.classList.remove('is-active');
      if (!allowRetry && progress > 0.05 && progress < 1) {
        finish(failKey);
      }
    };
    holdBtn.addEventListener('pointerdown', startHold);
    window.addEventListener('pointerup', endHold);
    window.addEventListener('pointercancel', endHold);
    cleanups.push(() => {
      window.removeEventListener('pointerup', endHold);
      window.removeEventListener('pointercancel', endHold);
    });
    return cleanup;
  }

  // 3. QTE_TAP 快速连点
  if (kind === 'QTE_TAP') {
    const targetTaps = Math.max(3, Number(cfg.targetTaps || 8));
    const okKey = pickKey(evaluated, ['SUCCESS', 'FOUND'], evaluated[0]?.key);
    bodyEl.innerHTML = `
      <div class="ci-meter-wrap">
        <div class="ci-meter-track"><div class="ci-meter-fill"></div></div>
        <button type="button" class="ci-action-btn ci-tap-btn">快速连点 (0/${targetTaps})</button>
      </div>
    `;
    const fillEl = bodyEl.querySelector('.ci-meter-fill');
    const tapBtn = bodyEl.querySelector('.ci-tap-btn');
    let taps = 0;
    tapBtn.addEventListener('click', () => {
      if (settled || engine?.paused) return;
      taps += 1;
      const pct = Math.min(100, (taps / targetTaps) * 100);
      if (fillEl) fillEl.style.width = `${pct.toFixed(1)}%`;
      tapBtn.textContent = `快速连点 (${taps}/${targetTaps})`;
      tapBtn.classList.remove('is-pulse');
      void tapBtn.offsetWidth;
      tapBtn.classList.add('is-pulse');
      if (taps >= targetTaps) finish(okKey);
    });
    return cleanup;
  }

  // 4. TIMING 时机靶区判定
  if (kind === 'TIMING') {
    const [zStart, zEnd] = Array.isArray(cfg.sweetSpotPct) && cfg.sweetSpotPct.length === 2
      ? cfg.sweetSpotPct
      : [38, 62];
    const allowRetry = cfg.allowRetry !== false;
    const okKey = pickKey(evaluated, ['SUCCESS', 'FOUND'], evaluated[0]?.key);
    const failKey = pickKey(evaluated, ['FAIL', 'TIMEOUT'], okKey);

    bodyEl.innerHTML = `
      <div class="ci-timing-wrap">
        <div class="ci-timing-track">
          <div class="ci-timing-zone" style="left:${zStart}%;width:${Math.max(8, zEnd - zStart)}%"></div>
          <div class="ci-timing-cursor"></div>
        </div>
        <button type="button" class="ci-action-btn ci-timing-btn">看准时机点击</button>
      </div>
    `;
    const cursorEl = bodyEl.querySelector('.ci-timing-cursor');
    const hitBtn = bodyEl.querySelector('.ci-timing-btn');
    let pos = 0;
    let dir = 1;
    let lastTs = performance.now();
    let rafId = null;

    const tick = (now) => {
      if (settled) return;
      const dt = (now - lastTs) / 1000;
      lastTs = now;
      if (!engine?.paused) {
        pos += dir * dt * 88;
        if (pos >= 100) { pos = 100; dir = -1; }
        else if (pos <= 0) { pos = 0; dir = 1; }
        if (cursorEl) cursorEl.style.left = `${pos.toFixed(1)}%`;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    cleanups.push(() => { if (rafId) cancelAnimationFrame(rafId); });

    const attempt = () => {
      if (settled || engine?.paused) return;
      if (pos >= zStart && pos <= zEnd) {
        finish(okKey);
      } else if (allowRetry) {
        showToast('时机偏移，再试一次！');
      } else {
        finish(failKey);
      }
    };
    hitBtn.addEventListener('click', attempt);
    const onKey = (e) => { if (e.code === 'Space') { e.preventDefault(); attempt(); } };
    window.addEventListener('keydown', onKey);
    cleanups.push(() => window.removeEventListener('keydown', onKey));
    return cleanup;
  }

  // 5. 默认 CHOICE / TIMED_CHOICE / CLICK / ACTION_ZONE
  const clickable = evaluated.filter((o) => String(o.key).toUpperCase() !== 'TIMEOUT');
  const layoutClass = kind === 'ACTION_ZONE'
    ? (cfg.zoneLayout === 'TOP_BOTTOM' ? 'ci-choices-col' : 'ci-choices-row')
    : 'ci-choices-col';

  bodyEl.innerHTML = `
    <div class="ci-choices ${layoutClass}">
      ${clickable.map((o) => `
        <button type="button" class="ci-choice-btn ${o.unlocked ? '' : 'is-locked'}" data-key="${escapeHtml(o.key)}" ${o.unlocked ? '' : 'disabled'} title="${escapeHtml(o.lockedReason || '')}">
          <span class="ci-choice-key">${o.unlocked ? escapeHtml(o.key) : '🔒'}</span>
          <span class="ci-choice-text">
            <span>${escapeHtml(o.label || o.key)}</span>
            ${o.unlocked ? '' : `<small class="ci-lock-reason">${escapeHtml(o.lockedReason || '未满足解锁条件')}</small>`}
          </span>
        </button>
      `).join('')}
    </div>
  `;

  bodyEl.querySelectorAll('.ci-choice-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (settled || btn.disabled) return;
      finish(btn.getAttribute('data-key'));
    });
  });

  return cleanup;
}
