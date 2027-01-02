import { cleanup } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach } from 'vitest'

import { assertNoDuplicateAlertText } from './duplicate-alerts'

// jsdom は ResizeObserver を実装していない。PageHeader
// （components/page.tsx）と CircuitBreakerBanner が使うため、
// テスト環境向けに no-op のスタブを用意する。
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

globalThis.ResizeObserver ??= ResizeObserverStub

// jsdom は window.scrollTo を実装していない。呼び手は 2 つある。
//   - TanStack Virtual の useWindowVirtualizer（components/program-list.tsx）が
//     初期位置合わせのために呼ぶ
//   - TanStack Router のスクロール復元がナビゲーションのたびに呼ぶ（ルーターを
//     使うテスト全般。routes.test.tsx が個別に置いていたスタブをここに集約し、
//     test/router.tsx の renderInRouter を使うテストにも効かせる）
// どちらも無いとテストのたびに "Not implemented" が標準エラーに出るだけで
// テスト自体は落ちないが、無関係な例外でログが埋まる。可視判定の正しさ自体は
// lib/list-virtualization.ts 側で担保する。
// jsdom がすでに「投げるだけ」の実装を持っているため `??=` では上書きできない。
window.scrollTo = (() => {}) as typeof window.scrollTo

// jsdom は Element.prototype.scrollIntoView を**そもそも持っていない**
// （`'scrollIntoView' in el === false`。呼ぶと TypeError で落ちる）。
// SearchPage（pages/search.tsx）が検索の決着時に結果の先頭へ移すために呼ぶ。
// **スクロールが実際に起きたかは jsdom では判定できない**（レイアウトが無い）。
// 呼ばれたことだけをテストで固定し、位置そのものの合否は実ブラウザ
// （web/e2e/search-mobile.mjs の④）で見る。
Element.prototype.scrollIntoView = function (this: Element) {}

// jsdom は HTMLMediaElement.prototype.load を実装していない。LivePlayer
// （components/live-player.tsx）が破棄時に呼ぶ（次のチャンネルへセグメント要求が
// 残らないようにするため）。window.scrollTo と同じ理由でスタブする。
HTMLMediaElement.prototype.load = function (this: HTMLMediaElement) {}

// jsdom の play() は「未実装」で undefined を返す。ポスターの ▶ で作られたプレイヤーは最初の
// canplay で play() を呼ぶので、実ブラウザと同じく Promise を返すスタブを置く（再生が実際に
// 進むかは jsdom では判定できない。web/e2e/ の実ブラウザで見る）。
HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
  return Promise.resolve()
}

// jsdom 31.1.0 で window.matchMedia と pointer capture が入った。テストは matchMedia の無い環境
// （useMediaQuery は false、録画詳細の既定タブはデスクトップ扱い）を既定に書かれている。また jsdom の
// setPointerCapture / releasePointerCapture は pointerId が 1（マウス）以外だと例外を投げる。
// どちらも消して 31.0 までと同じ環境にする。matchMedia が要るテストは自分で差し込む。
Reflect.deleteProperty(window, 'matchMedia')
for (const name of ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture']) {
  Reflect.deleteProperty(Element.prototype, name)
}

// vitest config で test.globals を有効にしていないため、
// @testing-library/react の自動クリーンアップ検出（グローバル afterEach の有無）
// が働かない。前のテストの DOM がそのまま残ると screen クエリが複数要素に
// マッチして誤検知するので、明示的に各テスト後に unmount する。
// 同じ文言を重ねて読み上げないよう、終了時の DOM を cleanup より先に検査する。
// 検査で失敗しても次のテストへ DOM を残さないよう cleanup は finally で行う。
afterEach(() => {
  try {
    assertNoDuplicateAlertText()
  } finally {
    cleanup()
  }
})
