/**
 * publishHeight は element の高さ（境界ボックス、px 単位で丸める）を target の CSS 変数 name に書き出し、
 * 書き出しをやめる関数を返す。
 *
 * 高さは ResizeObserver の通知から読む。通知はレイアウトの後・描画の前に届き、書き換えたスタイルはその
 * 描画に間に合うので、最初の描画から値が合う。マウント時に offsetHeight を読むと、React のコミットの途中で
 * レイアウトを強制する。CPU を 4 倍遅くしたスマホでは、これが画面を開くたびに 1 回 40〜55 ms かかっていた。
 * 祖先に変数を書くと子孫のスタイルが計算し直しになるので、値が変わったときだけ書く。target にまだ値が
 * 無いときは fallback（参照側の var() の既定値）が効いているものとみなす。
 */
export function publishHeight(element: HTMLElement, target: HTMLElement, name: string, fallback = ''): () => void {
  let written = target.style.getPropertyValue(name) || fallback
  const observer = new ResizeObserver((entries) => {
    const entry = entries.at(-1)
    if (!entry) return
    const box = entry.borderBoxSize?.[0]
    const height = box ? Math.round(box.blockSize) : element.offsetHeight
    const value = `${height}px`
    if (value === written) return
    written = value
    target.style.setProperty(name, value)
  })
  observer.observe(element)
  return () => observer.disconnect()
}
