from pathlib import Path
import sys
p=Path(sys.argv[1]);s=p.read_text()
a="const relay = { mode: 'live', requests: [], stopping: false }"
assert s.count(a)==1
s=s.replace(a,a+'\nlet b1ARequests = 0')
a="""    request.flushed = res.writableFinished
  })"""
b=a+"""
  if (relay.mode === 'end' && request.path === streamPathOf(SERVICE_A) && ++b1ARequests === 2) {
    log('PROBE2510 held second B1 response before headers')
    return
  }"""
assert s.count(a)==1
p.write_text(s.replace(a,b))
