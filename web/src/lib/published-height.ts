/**
 * observeHeight は el の高さ（border box、offsetHeight と同じ整数の px）を、変わったときだけ write に渡す。
 * 戻り値は観測の解除。
 *
 * 高さは ResizeObserver の通知の値で読み、offsetHeight は読まない。React の layout effect で offsetHeight を
 * 読むと、その場でページ全体のレイアウトを強制する。ResizeObserver はそのフレームのレイアウトの後、描画の前に
 * 通知するので、書いた値は最初の描画から効く。
 *
 * 書く先は CSS 変数で、値が同じでも書けば、継承する子孫のスタイルを全部計算し直す。current は今の値
 * （まだ書いていなければ、読む側の既定値と同じ値）で、これと同じ値は書かない。
 */
export function observeHeight(el: Element, current: string, write: (value: string) => void): () => void {
  let last = current
  const observer = new ResizeObserver((entries) => {
    const entry = entries.at(-1)
    if (!entry) return
    const box = entry.borderBoxSize?.[0]
    const height = box ? box.blockSize : (entry.target as HTMLElement).offsetHeight
    const value = `${Math.round(height)}px`
    if (value === last) return
    last = value
    write(value)
  })
  observer.observe(el)
  return () => observer.disconnect()
}
