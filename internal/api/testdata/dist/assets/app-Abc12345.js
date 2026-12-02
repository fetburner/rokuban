export function greet(name) {
  return 'hello, ' + name + '!';
}
export function farewell(name) {
  return 'goodbye, ' + name + '.';
}
console.log(greet('rokuban'), farewell('embed'));
// fixed fixture for the embed.FS test: real ModTime-less embedded asset
