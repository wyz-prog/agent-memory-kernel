// 底线策略钩子（可注入）。
//
// 原来的实现读的是「人格宪法」（constitution-lib.js），那是**私人内容**：里面写着
// 宿主的做人底线、禁忌词、越权红线。这些东西不进这个包，也不该跟着一起分发。
//
// 所以这里只留一个空壳：默认放行一切，宿主自己 setPolicy() 注进自己的底线判定。
// 约定：返回值必须是对象，且带布尔字段 violated；为真时用 why / hit 说明原因。
//
//   import { setPolicy } from './policy.js';
//   setPolicy((text) => /不能记的事/.test(text)
//     ? { violated: true, why: '这条踩了宿主自己的底线', hit: '不能记的事' }
//     : { violated: false });
//
// 不注入 = 不设底线。这个默认值是刻意的：一个通用库不该替宿主定义"什么不能记"。

let impl = () => ({ violated: false });

export function detectViolation(text) {
  try {
    const r = impl(text);
    return r && typeof r === 'object' ? r : { violated: false };
  } catch {
    // 宿主自己的策略抛错时，不要连累写入：放行并在返回值里标明策略失效。
    return { violated: false, policyError: true };
  }
}

export function setPolicy(fn) {
  impl = typeof fn === 'function' ? fn : () => ({ violated: false });
}