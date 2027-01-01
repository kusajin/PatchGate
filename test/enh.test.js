'use strict';
// v0.2.17 增强检测测试：熵 + 拼接 sink + 端到端（真 bin/galamoth 子进程）
const path=require('path'),os=require('os');const {spawnSync}=require('child_process');const fs=require('fs');const crypto=require('crypto');
const ROOT=path.resolve(__dirname,'..');const E=require(path.join(ROOT,'src/enhance'));
let P=0,F=0;function ok(n,c,x){c?P++:F++;console.log((c?'✔ ':'✘ ')+n+(c?'':'   ← '+x));}
// T-ENT：无变量名密钥
ok('T-ENT-1 随机串 qaz7ZR3!pvLm9x@2wY 高熵',E.highEntropyTokens('String k="qaz7ZR3!pvLm9x@2wY";').length===1,'');
ok('T-ENT-2 root123 不算高熵(短/低熵)',E.highEntropyTokens('String p="root123";').length===0,'');
ok('T-ENT-3 URL 不算',E.highEntropyTokens('String u="https://example.com/a/b?c=d";').length===0,'');
ok('T-ENT-4 环境变量占位符不算',E.highEntropyTokens('String k="${DB_PASSWORD}";').length===0,'');
ok('T-ENT-5 evidence 不含明文',!(E.analyzeLineRel('String k="qaz7ZR3!pvLm9x@2wY";')||{}).ev.includes('qaz7ZR3!pvLm9x@2wY'),'');
ok('T-SINK-6 execute 拼接',!!E.analyzeLineRel('ps.execute("select 1 from t where id="+id);'),'');
ok('T-SINK-7 无变量名 SQL 锚点拼接',(E.analyzeLineRel('return "select * from users order by "+col;')||{}).kind==='sqli-sink','');
ok('T-SINK-8 Runtime.exec 命令拼接',(E.analyzeLineRel('Runtime.getRuntime().exec("sh -c "+cmd);')||{}).kind==='injection-sink','');
ok('T-SINK-9 安全参数化不报',E.analyzeLineRel('ps=conn.prepareStatement("select * from t where id=?");')===null,'');
ok('T-SINK-10 日志拼接',(E.analyzeLineRel('LOGGER.info("login "+user);')||{}).kind==='log-injection','');
// 端到端
const repo=path.join(os.tmpdir(),'galamoth-fEnh');fs.rmSync(repo,{recursive:true,force:true});fs.mkdirSync(repo+'/src/main/java/demo',{recursive:true});
fs.writeFileSync(repo+'/src/main/java/demo/Svc.java','package demo;\npublic class Svc {\n  void a(String id){ return "select * from users where id="+id; }\n  void b(){ String k="qaz7ZR3!pvLm9x@2wY"; use(k); }\n  void c(String n){ LOGGER.info("hi "+n); }\n  void d(String c){ Runtime.getRuntime().exec("sh -c "+c); }\n}\n');
fs.writeFileSync(repo+'/pom.xml','<project><dependencies><dependency><groupId>org.apache.logging.log4j</groupId><artifactId>log4j-core</artifactId><version>2.14.1</version></dependency></dependencies></project>');
// G0 要求干净 git 仓库，否则 exit 21 不写报告
spawnSync('git',['init','-q'],{cwd:repo});spawnSync('git',['config','user.email','t@t'],{cwd:repo});spawnSync('git',['config','user.name','t'],{cwd:repo});
// v0.2.18：StringBuilder 多行拼接 fixture（v0.1 和单行增强都抓不到）
fs.writeFileSync(repo+'/src/main/java/demo/Sb.java','package demo;\nimport java.sql.*;\npublic class Sb {\n  void f(String id) throws SQLException {\n    StringBuilder sb = new StringBuilder("select * from users where id=");\n    sb.append(id);\n    Statement st = conn.createStatement();\n    st.execute(sb.toString());\n  }\n}\n');
// v0.2.18：安全 StringBuilder（只 append 常量、无变量）不应报
fs.writeFileSync(repo+'/src/main/java/demo/SbSafe.java','package demo;\nimport java.sql.*;\npublic class SbSafe {\n  void f() throws SQLException {\n    StringBuilder sb = new StringBuilder("select 1");\n    sb.append(" from dual");\n    Statement st = conn.createStatement();\n    st.execute(sb.toString());\n  }\n}\n');
spawnSync('git',['add','-A'],{cwd:repo});spawnSync('git',['commit','-q','-m','fixture'],{cwd:repo});
function run(a){const r=spawnSync('node',[path.join(ROOT,'bin/galamoth')].concat(a),{cwd:repo,env:Object.assign({},process.env,{GALAMOTH_FIXTURE_ROOT:repo}),encoding:'utf8'});return r;}
let r1=run(['scan','.','--json']); // --json 时报告走 stdout
let j; try{ j=JSON.parse(r1.stdout);}catch(e){ console.log('✘ T-E2E-0 stdout 解析失败 exit='+r1.status+' '+String(r1.stdout).slice(0,200)+String(r1.stderr).slice(-300)); process.exit(1);}
const ids=(j.findings||[]).map(f=>f.ruleId+'@'+String(f.file||f.path||'').split('/').pop()+':'+(f.line||0));
ok('T-E2E-11 无变量名密钥被 entropy 检出(阻断)',ids.some(x=>x.startsWith('secret-entropy')),ids.join(','));
ok('T-E2E-12 SQL 拼接(sink 扩展) Svc.java:3',ids.some(x=>x==='sqli-concat@Svc.java:3'),ids.join(','));
ok('T-E2E-13 命令拼接 Svc.java:6',ids.some(x=>x==='cmdi-concat@Svc.java:6'),ids.join(','));
ok('T-E2E-13b 日志注入 Svc.java:5(不阻断)',ids.some(x=>x==='log-injection@Svc.java:5'),ids.join(','));
ok('T-E2E-14 log4j CVE 仍在',ids.some(x=>x.includes('cve-dependency')),ids.join(','));
const mdBlob=(function(){const r=run(['scan','.']);try{return fs.readFileSync(path.join(repo,'.galamoth','galamoth-report.md'),'utf8');}catch(e){return '';}})();
ok('T-E2E-15 报告(.md)与json均无 qaz7ZR3 明文',!!mdBlob && !mdBlob.includes('qaz7ZR3') && !r1.stdout.includes('qaz7ZR3'),'mdLen='+mdBlob.length);
ok('T-E2E-15b 覆盖率 secrets=HEURISTIC(非OK)',j.coverage&&j.coverage.secrets==='HEURISTIC',JSON.stringify(j.coverage));
const rOffEnv=Object.assign({},process.env,{GALAMOTH_NO_ENHANCE:'1',GALAMOTH_FIXTURE_ROOT:repo});delete rOffEnv.GALAMOTH_FIXTURE_ROOT2;
const off=spawnSync('node',[path.join(ROOT,'bin/galamoth'),'scan','.','--json'],{cwd:repo,env:rOffEnv,encoding:'utf8'});
let offIds=[];try{offIds=(JSON.parse(off.stdout).findings||[]).map(f=>f.ruleId);}catch(e){}
ok('T-E2E-16 开关关闭:无 entropy/sink 新增且仍因CVE exit=1',off.status===1&&!offIds.some(x=>/secret-entropy|cmdi-concat|log-injection/.test(x)),'exit='+off.status+' '+offIds.join(','));
// ---- v0.2.18：StringBuilder 跨行拼接 ----
ok('T-SB-17 单元:多行Sb拼接检出',(function(){const L=['StringBuilder sb = new StringBuilder("select * from users where id=");','sb.append(id);','st.execute(sb.toString());'];for(let i=0;i<L.length;i++){const h=E.detectSbJoin(L,i);if(h)return h.kind==='sqli-sb';}return false;})(),'');
ok('T-SB-18 单元:安全Sb(只append常量)不报',(function(){const L=['StringBuilder sb = new StringBuilder("select 1");','sb.append(" from dual");','st.execute(sb.toString());'];for(let i=0;i<L.length;i++){if(E.detectSbJoin(L,i))return false;}return true;})(),'');
ok('T-E2E-19 Sb.java:5 多行拼接被检出(sqli-concat)',ids.some(x=>x==='sqli-concat@Sb.java:5'),ids.join(','));
ok('T-E2E-20 SbSafe.java 安全拼接不报',!ids.some(x=>String(x).startsWith('sqli-concat@SbSafe.java')),ids.join(','));
// ---- v0.2.18：--no-enhance 命令行开关（不再只靠环境变量）----
const flagOff=spawnSync('node',[path.join(ROOT,'bin/galamoth'),'scan','.','--no-enhance','--json'],{cwd:repo,env:Object.assign({},process.env,{GALAMOTH_FIXTURE_ROOT:repo}),encoding:'utf8'});
let flagIds=[];let flagCov=null;try{const jj=JSON.parse(flagOff.stdout);flagIds=(jj.findings||[]).map(f=>f.ruleId+'@'+String(f.file||f.path||'').split('/').pop()+':'+(f.line||0));flagCov=jj.coverage;}catch(e){}
ok('T-FLAG-21 --no-enhance:无 secret-entropy/cmdi/sb 新增',!flagIds.some(x=>/secret-entropy|cmdi-concat|log-injection/.test(x))&&!flagIds.some(x=>x==='sqli-concat@Sb.java:5'),flagIds.join(','));
ok('T-FLAG-22 --no-enhance:覆盖率回退 DEGRADED(非HEURISTIC/OK)',flagCov&&flagCov.secrets==='DEGRADED'&&flagCov.sast==='DEGRADED',JSON.stringify(flagCov));
ok('T-FLAG-23 --no-enhance:仍因 log4j CVE exit=1',flagOff.status===1,'exit='+flagOff.status);

// ===== v0.2.19 高熵误报回归：8 类假密钥必须放行，真随机串必须仍报 =====
const HE=s=>E.highEntropyTokens('String x="'+s+'";').length;
ok('T-FP-24 UUID不报',        HE('550e8400-e29b-41d4-a716-446655440000')===0,'');
ok('T-FP-25 SHA256hex不报',   HE('A3F5C2E1B9D40876F2E5A1C8B3D70492F6A0E5D3C1B8A70492F6A0E5D3C1B8A7')===0,'');
ok('T-FP-26 MD5hex不报',      HE('d41d8cd98f00b204e9800998ecf8427e')===0,'');
ok('T-FP-27 证书Base64不报',  HE('MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAu2Qf')===0,'');
ok('T-FP-28 版本号不报',      HE('1.2.3-SNAPSHOT-20240101.RELEASE')===0,'');
ok('T-FP-29 CSS渐变不报',     HE('linear-gradient(135deg,#ff6b6b 0%,#4ecdc4 100%)')===0,'');
ok('T-FP-30 资源路径不报',    HE('/WEB-INF/classes/com/example/app/config/application.yml')===0,'');
ok('T-FP-31 SQL字面量不报',   HE('select id,name from users where status=1 order by id')===0,'');
ok('T-FP-32 自然语言不报',    HE('The quick brown fox jumps over the lazy dog today')===0,'');
ok('T-FP-33 枚举常量不报',    HE('APPLICATION_JSON_UTF8_VALUE_DEFAULT')===0,'');
ok('T-FP-34 类路径不报',      HE('com.example.service.impl.UserServiceImplFactory')===0,'');
ok('T-FP-35 日期格式不报',    HE('yyyy-MM-dd HH:mm:ss.SSS')===0,'');
ok('T-FP-36 printf不报',      HE('result-%s-%d-done-in-%dms')===0,'');
ok('T-TP-37 真随机串仍报',    HE('qaz7ZR3!pvLm9x@2wY')===1,'');
ok('T-TP-38 真随机串2仍报',   HE('Xk#9pLm2@qR7!vB4zQ8')>=1,'');  // 字母数字17位≥minLen16
ok('T-TP-38b 短随机串(字母数字<16)不报属预期', HE('Xk#9pLm2@qR7!vB4z')===0,'');
ok('T-FP-39 三元表达式片段不报', HE('") ? name + (len28)')===0 && HE('(name.length() > 64) ? "too long" : name')===0,'');
ok('T-FP-40 正则字面量不报', HE('^dev-cg-[a-z0-9-]+(-shadow)?$')===0,'');
ok('T-FP-41 多字面量行不跨引号误报（真实 PR 门禁发现）',
  E.analyzeLineRel("return { verdict: 'BLOCK', exitCode: 24, failureClass: 'RULES_TAMPERED' };")===null &&
  E.analyzeLineRel("require('fs').readFileSync(require('path').join(repoRoot, '.galamoth', 'CODEOWNERS'))")===null, '');
ok('T-FP-42 中文自然语言/占位符不报',
  HE('基线被改动且无 CODEOWNERS 审批（新增指纹/次数变多/到期推后）→ exit 30')===0 &&
  HE('containerAvailable:false → v0.2 autofix 顺延，v0.1 只读继续')===0 &&
  HE('不要反序列化不可信数据；用白名单 ObjectInputFilter 或改用 JSON。')===0, '');
ok('T-FP-43 英文报错文案前缀不报（CFD 真实仓 secret-entropy 误报）',
  HE('Invalid cfd.binlog configuration: ')===0 &&
  HE('invalid schemaVersion: ')===0 &&
  HE('Invalid configuration: ')===0 &&
  HE('qaz7ZR3!pvLm9x@2wY')===1, '');
console.log(`=== enh ${P} passed, ${F} failed ===`);process.exit(F?1:0);
