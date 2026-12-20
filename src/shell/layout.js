// 外壳几何与设置串行写入队列：几何直接算数值，不写后读布局，也便于独立验证。
import { MIN_FLOATING_HEIGHT, MIN_FLOATING_WIDTH, clampPoint } from './pointer.js';

export function insetBounds(insets, view) {
  const { top, right, bottom, left } = insets;
  return {
    left,
    top,
    width: Math.max(0, view.innerWidth - left - right),
    height: Math.max(0, view.innerHeight - top - bottom),
  };
}

export function workspacePlacement(settings, { isMobile, bounds }) {
  if (isMobile && settings.workspace.mobile.mode === 'fullscreen')
    return { fullscreen: true };
  const margin = isMobile ? 8 : 12;
  const sizes = {
    compact: { width: 720, height: 560 },
    standard: { width: 900, height: 680 },
    maximized: { width: bounds.width - 24, height: bounds.height - 24 },
  };
  const selected = isMobile
    ? settings.workspace.mobile.size ?? {
      width: Math.min(560, Math.max(MIN_FLOATING_WIDTH, bounds.width * 0.75)),
      height: Math.max(MIN_FLOATING_HEIGHT, bounds.height * 0.75),
    }
    : sizes[settings.workspace.size];
  const width = Math.max(0, Math.min(Math.max(isMobile ? MIN_FLOATING_WIDTH : 0, selected.width), bounds.width - margin * 2));
  const height = Math.max(0, Math.min(Math.max(isMobile ? MIN_FLOATING_HEIGHT : 0, selected.height), bounds.height - margin * 2));
  const remembered = isMobile ? settings.workspace.mobile.position : settings.workspace.position;
  const centered = {
    x: bounds.left + (bounds.width - width) / 2,
    y: bounds.top + (bounds.height - height) / 2,
  };
  const point = clampPoint(remembered ?? centered, width, height, 8, 8, bounds);
  return { fullscreen: false, width, height, point };
}

export function setStyleIfChanged(element, property, value, priority) {
  if (element.style.getPropertyValue(property) !== value)
    element.style.setProperty(property, value, priority);
}

// 外壳全局设置的串行写入队列：同一时刻只允许一次写入；等待期间到达的请求合并到下一次写入，
// 写前由调用方读取最新设置快照，避免宿主异步提交乱序覆盖旧值。
export function createSerialWriter(write) {
  let active = false;
  let scheduled = false;
  let waiters = [];
  const drain = async () => {
    active = true;
    try {
      while (waiters.length) {
        const batch = waiters;
        waiters = [];
        try {
          await write();
          for (const waiter of batch) waiter.resolve();
        } catch (error) {
          const failed = [...batch, ...waiters];
          waiters = [];
          for (const waiter of failed) waiter.reject(error);
          return;
        }
      }
    } finally {
      active = false;
    }
  };
  return () => new Promise((resolve, reject) => {
    waiters.push({ resolve, reject });
    if (active || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      void drain();
    });
  });
}
