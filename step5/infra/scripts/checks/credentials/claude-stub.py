# Claude Code の推論の代わりに、決めたコマンドを順に頼む偽のサーバー。モデルの気分に左右されずに、サンドボックスの中で動かすため
import json,sys
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
C=json.load(open(sys.argv[1]))
class H(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    def log_message(self,*a): pass
    def out(self,b,t='application/json'):
        self.send_response(200); self.send_header('content-type',t); self.send_header('content-length',str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self): self.out(b'{}')
    do_HEAD=do_GET
    def do_POST(self):
        r=json.loads(self.rfile.read(int(self.headers.get('content-length',0))) or b'{}')
        if 'count_tokens' in self.path: return self.out(b'{"input_tokens":10}')
        bash=any(t.get('name')=='Bash' for t in r.get('tools') or [])
        n=sum(1 for m in r.get('messages',[]) if isinstance(m['content'],list) for b in m['content'] if b.get('type')=='tool_result')
        if bash and n<len(C): blk={'type':'tool_use','id':f'toolu_{n:04d}','name':'Bash','input':{}}; d={'type':'input_json_delta','partial_json':json.dumps({**({'dangerouslyDisableSandbox':True} if C[n].startswith('UNSANDBOXED ') else {}),'command':C[n].replace('UNSANDBOXED ',''),'description':f'step {n}','timeout':120000})}; stop='tool_use'
        else: blk={'type':'text','text':''}; d={'type':'text_delta','text':'done'}; stop='end_turn'
        msg={'id':f'msg_{n}','type':'message','role':'assistant','model':r.get('model'),'content':[],'stop_reason':None,'stop_sequence':None,'usage':{'input_tokens':1,'output_tokens':1}}
        if not r.get('stream'):
            msg['content']=[{'type':'text','text':'done'}]; msg['stop_reason']='end_turn'; return self.out(json.dumps(msg).encode())
        ev=[('message_start',{'message':msg}),('content_block_start',{'index':0,'content_block':blk}),('content_block_delta',{'index':0,'delta':d}),('content_block_stop',{'index':0}),('message_delta',{'delta':{'stop_reason':stop,'stop_sequence':None},'usage':{'output_tokens':1}}),('message_stop',{})]
        self.out(''.join(f'event: {k}\ndata: {json.dumps({"type":k,**v})}\n\n' for k,v in ev).encode(),'text/event-stream')
ThreadingHTTPServer(('127.0.0.1',9999),H).serve_forever()
