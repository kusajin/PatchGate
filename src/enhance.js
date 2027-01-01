'use strict';
// v0.2.17 检出率增强：① 高熵字符串（不依赖变量名）② 拼接 sink 扩展（不只有 execute(）
// 输出 evidence 一律脱敏：字面量 → "S"，只保留 前3…后2 + 熵 + 结构指纹
function shannon(s){const c={};for(const ch of s)c[ch]=(c[ch]||0)+1;let h=0;const n=s.length;for(const k in c){const p=c[k]/n;h-=p*Math.log2(p);}return h;}
function classCount(s){let k=0;if(/[a-z]/.test(s))k++;if(/[A-Z]/.test(s))k++;if(/[0-9]/.test(s))k++;if(/[^A-Za-z0-9]/.test(s))k++;return k;}
const STOP=new Set(['true','false','null','undefined','this','super','return','typeof','instanceof','function','class','extends','implements','interface','throws','public','private','protected','static','final','void','valueof','tostring','equals','utf-8','utf8','application','json','text','localhost','example','classpath','content-type','authorization','bearer','sha256','sha-256','md5','hmacsha256','aes','rsa','gbk','iso-8859-1','default','script','charset']);

// ===== v0.2.19 高熵误报过滤层 =====
// 目标：放行"看起来随机但不是密钥"的 8 类假阳性，同时保住真随机串（如 qaz7ZR3!pvLm9x@2wY）
// 所有过滤都在 shannon/classCount 门之前做，命中即跳过该 token。
function _isPureHex(s){ return /^[0-9a-fA-F]{12,}$/.test(s); }                       // 哈希/hex 串（sha/md5/hex 密钥都算，宁漏报不误报）
function _isDottedIdent(s){ return /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(s); } // com.example.Foo / 配置键 a.b.c
function _isUpperSnake(s){ return /^[A-Z_][A-Z0-9_]*$/.test(s) && s.includes('_'); }    // 枚举常量 APPLICATION_JSON_UTF8
function _isVersion(s){ return /\d+\.\d+/.test(s) && /(SNAPSHOT|RELEASE|RC|BETA|ALPHA|FINAL|GA|preview|build|rev|\.d{4,})/i.test(s); }
function _isNaturalLang(s){
  // 字典式英文词（允许 camelCase、长词如 configuration）占比高且含空白 → 自然语言/报错文案，不是密钥
  // 至少 2 个纯字母词段：覆盖 "invalid schemaVersion: "、"Invalid cfd.binlog configuration: " 等 2~3 词报错前缀
  if(!/\s/.test(s))return false;
  const segs=s.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  if(segs.length<2)return false;
  let dictLen=0,total=0;
  for(const w of segs){ total+=w.length; if(/^[a-z]{3,}$/.test(w)) dictLen+=w.length; }
  return total>0 && dictLen/total>=0.8;
}
function _isCss(s){ return /[#{}]/.test(s) && /(linear-gradient|radial-gradient|rgba?\(|hsla?\(|\bpx\b|\bdeg\b|\bem\b|\brem\b|\bvw\b|\bvh\b|!important|transparent|solid|dashed)/i.test(s); }
function _isResourcePath(s){ const segs=s.split('/').filter(Boolean); return s.startsWith('/')&&segs.length>=2 || segs.length>=3 && /\.\w{2,5}$/.test(s); }
function _isSqlLiteral(s){ return /(select|insert|update|delete|from|where|order by|group by|union|join|create|drop|alter|truncate)\b/i.test(s) && /\s/.test(s); }
function _isFormatStr(s){ return /(%[sdifxXb%].*%[sdifxXb%])/.test(s) || /\{\d+.*\{\d+/.test(s) || /(yyyy|MM|dd|HH|mm|ss).*(yyyy|MM|dd|HH|mm|ss)/.test(s); }
function _isDerBody(s){ return /^MII[A-Za-z0-9+\/=]{16,}$/.test(s); } // PEM/DER(证书/公钥) 主体，Base64 但非密钥
// 代码/表达式/正则片段（不是密钥）：典型形态是 Java 三元表达式片段、带空格的拼接表达式、正则字面量
function _isCodeFragment(s){
  if(!/[A-Za-z]/.test(s))return false;
  if(/\?[^?]{0,40}:/.test(s)&&/[()+\-*/]/.test(s))return true;                       // a ? b : c 片段
  if(/[()]/.test(s)&&/[?+*]/.test(s)&&/\s/.test(s))return true;                      // ") ? ... + (" 类表达式片段
  if(/(\^|\$|\\[dwsb]|\[\^?[A-Za-z0-9-]+\]|\.\*|\.\+|\(\?:)/.test(s)&&/[\\\[\]()^$*+?|]/.test(s))return true; // 正则
  if(/\s/.test(s)&&/[{};=<>]/.test(s))return true;                                   // 带空白的代码/配置片段
  return false;
}

// 中文/Unicode 自然语言与占位符：密钥/口令几乎不含 CJK 字符，宁漏报不误报
function _hasCjk(s){ return (s.match(/[\u4e00-\u9fff]/g)||[]).length>=2; }
function _isPlaceholder(s){ return /<[A-Za-z][\w-]*>/.test(s); }

const FP_REASONS={pureHex:'hex串',dotted:'点分标识',upperSnake:'枚举常量',version:'版本号',natural:'自然语言',css:'CSS/样式',respath:'资源路径',sql:'SQL字面量',fmt:'格式串',der:'证书体',code:'代码/表达式片段',placeholder:'占位符',cjk:'中文自然语言'};
function _fpReason(s){
  if(_isDerBody(s))return FP_REASONS.der;
  if(_isCodeFragment(s))return FP_REASONS.code;
  if(_isPlaceholder(s))return FP_REASONS.placeholder;
  if(_hasCjk(s))return FP_REASONS.cjk;
  if(_isPureHex(s))return FP_REASONS.pureHex;
  if(_isFormatStr(s))return FP_REASONS.fmt;
  if(_isDottedIdent(s))return FP_REASONS.dotted;
  if(_isUpperSnake(s))return FP_REASONS.upperSnake;
  if(_isVersion(s))return FP_REASONS.version;
  if(_isCss(s))return FP_REASONS.css;
  if(_isResourcePath(s))return FP_REASONS.respath;
  if(_isSqlLiteral(s))return FP_REASONS.sql;
  if(_isNaturalLang(s))return FP_REASONS.natural;
  return null;
}

// 顺序扫描字符串字面量：避免正则从"上一个字面量的闭合引号"起匹配，把两段代码之间的文本误当字符串
function scanStringLiterals(line){
  const out=[]; let i=0;
  while(i<line.length){
    const ch=line[i];
    if(ch==='"'||ch==="'"){
      const q=ch; let j=i+1, buf='';
      while(j<line.length){
        const c=line[j];
        if(c==='\\'){ buf+=c+(line[j+1]||''); j+=2; continue; }
        if(c===q) break;
        if(c==='\n') break;
        buf+=c; j++;
      }
      if(j<line.length && line[j]===q){ out.push(buf); i=j+1; continue; }
      i++; continue;
    }
    i++;
  }
  return out;
}

function highEntropyTokens(line,opts){
  const o=opts||{},minLen=o.minLen||16,minH=o.minEntropy===undefined?3.45:o.minEntropy;const out=[];
  for(const s of scanStringLiterals(line)){
    if(s.length<10||s.length>512)continue;
    const alnum=s.replace(/[^A-Za-z0-9]/g,'');
    if(alnum.length<minLen||s.length<12)continue;
    // —— v0.2.17 既有放行（URL/邮箱/占位/JSON/文件名/STOP/重复）——
    if(/^https?:\/\//i.test(s)||/^[-\w.]+\.(com|cn|org|net|io|gov|edu|local|internal|dev|xyz|top|vip)(\/|:|$|\?)/i.test(s))continue;
    if(/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(s))continue;
    if(/^\$[{]/.test(s)||/^%[A-Za-z_]+%$/.test(s)||/^[{][{]/.test(s))continue;
    if(/^[{[].*[}\]]$/.test(s))continue;
    if(/^[\w.-]+\.(java|xml|json|yml|yaml|sql|js|ts|vue|go|rs|py|properties|class|jar|pem|key|p12|jks)$/i.test(s))continue;
    if(/^\.?[\w.-]+(\/[\w.-]+){2,}$/.test(s))continue;
    const low=s.toLowerCase();if(STOP.has(low)||/^(.)\1+$/.test(s))continue;
    // —— v0.2.19 新增误报过滤 ——
    if(_fpReason(s))continue;
    const h=shannon(s);
    // classCount>=3 保持；但对含符号的真随机串同样要求熵。真密钥 qaz7ZR3!pvLm9x@2wY 有4类、熵4.17 → 通过
    if(h>=minH&&classCount(s)>=3)out.push({entropy:Math.round(h*100)/100,redacted:s.slice(0,3)+'…'+s.slice(-2)+'(len'+s.length+')'});
  }
  return out;
}

function normEvidence(line){
  return line.trim().replace(/\\"/g,'Q').replace(/\\'/g,'Q')
    .replace(/"[^"]*"/g,'"S"').replace(/'[^']*'/g,"'S'").replace(/`[^`]*`/g,'`T`')
    .replace(/\$[{][^}]*[}]/g,'${V}')
    .replace(/\b[A-Za-z_]\w*\d\w*\b/g,'ID')
    .replace(/\s+/g,' ').slice(0,150);
}
// 行里有 字符串 + 变量 拼接 或 模板插值
function hasJoin(line){
  const st=line.replace(/"[^"]*"/g,'S').replace(/'[^']*'/g,'S').replace(/`[^`]*`/g,'S').replace(/\$[{][^}]*[}]/g,'${V}');
  return /(S|\$[{]V[}])\s*\+|\+\s*(S|\$[{]V[}])|\$[{][A-Za-z_$][\w.]*[.()\w]*[}]/.test(st);
}

// SQL：关键字 + （中间任意） + " +  或  " + SQL关键字
// 注意：这里全部用字符类 [ ] 代替 \s，避免任何转义层级问题
const SQLTAIL=new RegExp('"(?:\\s|\\/\\/)*\\+(?![+=])','');
const SQL_HEAD=new RegExp('^\\s*"(?:select|insert|update|delete|drop|union|from|where|order by|group by|into)','i');
const SQL_MID=new RegExp('(?:^|[^\\w])(?:select|insert|update|delete|union|from|where|order by|group by)[^;"\']{0,160}"\\s*\\+','i');
// sink 后直接拼 SQL 字符串：xxx("select ..." + / + "select
const SINK_SQL=new RegExp('(?:execute|exec|query|update|prepareStatement|prepareCall|createNativeQuery|nativeQuery|queryForObject|queryForList|getConnection)\\s*\\([^;)(]{0,120}?(?:select|insert|update|delete|from|where)','i');
const CMD=new RegExp('(?:Runtime[^\\w]{0,40}?\\.\\s*exec|ProcessBuilder\\s*\\(|\\$\\s*sh\\s*\\(|\\$\\s*exec\\s*\\(|\\$\\s*cmd\\s*\\(|Runtime\\s*getRuntime)','i');
const LOG=new RegExp('(?:\\bLOG\\b|\\blogger\\b|\\bLOGGER\\b|System\\.out|System\\.err|\\bprintln\\b|\\bprintf\\b|console\\.(?:log|warn|error))','i');

function analyzeLineRel(line){
  const toks=highEntropyTokens(line);
  if(toks.length)return{kind:'high-entropy',seed:'entropy'+toks.map(t=>t.entropy).join(','),ev:'高熵字面量×'+toks.length+' 首='+toks[0].redacted};
  if(!hasJoin(line))return null;
  if(SQL_MID.test(line)||SQL_HEAD.test(SQLTAIL.test(line)?line.replace(/^[^"]*/,''):'x'.repeat(0)+line.slice(0,0))&&SQLTAIL.test(line)||SINK_SQL.test(line))
    return{kind:'sqli-sink',seed:'sql'+normEvidence(line),ev:normEvidence(line)};
  if(CMD.test(line))return{kind:'injection-sink',seed:'cmd'+normEvidence(line),ev:normEvidence(line)};
  if(LOG.test(line))return{kind:'log-injection',seed:'log'+normEvidence(line),ev:normEvidence(line)};
  return null;
}
function isSqlJoin(line){return hasJoin(line)&&(SQL_MID.test(line)||SQL_HEAD.test(line)&&SQLTAIL.test(line)||SINK_SQL.test(line));}

// ===== v0.2.18 StringBuilder / StringBuffer / StringJoiner 跨行拼接检测 =====
// 典型漏检形态（v0.1 和 analyzeLineRel 都抓不到，因为 SQL 字面量行没有 "+变量"，变量在另一行 append）：
//   StringBuilder sb = new StringBuilder("select * from users where id=");
//   sb.append(id);
//   stmt.execute(sb.toString());
// 策略：以第 i 行为窗口起点，向后看 WIN 行；窗口内【同时】出现
//   ① 一个含 SQL 关键字的字符串字面量（在 new XxxBuilder("...") 或 .append("...") 里）
//   ② 一次 .append(<非字符串变量>)  —— 变量拼进 SQL
// 且窗口内或窗口后一行出现 sink（execute/query/update/...）→ 判 sqli-sink。命中行 = 出现 ① 的那行。
const SB_WIN = 5;
const SB_CTOR = /(?:StringBuilder|StringBuffer|StringJoiner|StringWriter)\s*\(\s*["'][^"']{0,200}["']\s*\)/;
const SQLKW = /(select|insert\s+into|update|delete\s+from|delete|drop|union|truncate|alter\s+table|create\s+table|from|where|order\s+by|group\s+by)\b/i;
const APPEND_VAR = /\.(?:append|add)\s*\(\s*([A-Za-z_$][\w.]*)\s*\)/;      // .append(var)
const APPEND_SQLSTR = /\.(?:append|add)\s*\(\s*["']([^"']{3,200})["']\s*\)/; // .append("sql 片段")
const SINK_CALL = /\.(?:execute|executeQuery|executeUpdate|executeBatch|query|queryForObject|queryForList|update|prepareStatement|prepareCall|createNativeQuery|createQuery)\s*\(/;

// 判断一个 Java 字符串字面量内容是否像 SQL 片段
function _looksSql(s){ return SQLKW.test(s) && /[\s(=<>]/.test(s); }

// 返回 {line:命中行号(1-based,相对传参起点), kind:'sqli-sb', ev} 或 null
// lines: 整个文件行数组；i: 起点行索引（0-based）
function detectSbJoin(lines, i){
  const end = Math.min(lines.length - 1, i + SB_WIN - 1);
  let sqlLineIdx = -1, sqlSnippet = '', varAppend = false, sink = false;
  for (let j = i; j <= end; j++){
    const L = lines[j];
    if (sqlLineIdx < 0){
      // ① 构造子里带 SQL 字符串
      let m = L.match(SB_CTOR);
      if (m && _looksSql(m[0])) { sqlLineIdx = j; sqlSnippet = m[0]; }
      if (sqlLineIdx < 0){
        // .append("sql...")
        let ms = L.match(APPEND_SQLSTR);
        if (ms){ for (let k=1;k<ms.length && sqlLineIdx<0;k++){ if(_looksSql(ms[k])){ sqlLineIdx=j; sqlSnippet=ms[k]; } } }
        // 裸 SQL 字符串字面量 + 本行有 SB 变量（StringBuilder a; a.append... 前一态）
        if (sqlLineIdx < 0 && /(StringBuilder|StringBuffer|StringJoiner)\b/.test(L)){
          const mm = L.match(/"([^"\\]{6,200})"/);
          if (mm && _looksSql(mm[1])) { sqlLineIdx = j; sqlSnippet = mm[1]; }
        }
      }
    }
    // ② .append(变量)
    if (APPEND_VAR.test(L)) varAppend = true;
    // sink
    if (SINK_CALL.test(L)) sink = true;
  }
  // sink 允许在窗口之外一点（sb.toString() 传进 execute 通常紧跟窗口，放宽到 end+2）
  if (!sink){
    const end2 = Math.min(lines.length - 1, end + 2);
    for (let j = end + 1; j <= end2; j++){ if (SINK_CALL.test(lines[j])) { sink = true; break; } }
  }
  if (sqlLineIdx >= 0 && varAppend && sink)
    return { lineNo: sqlLineIdx + 1, kind: 'sqli-sb', ev: 'SB拼接 ' + normEvidence(sqlSnippet.slice(0,80)) };
  return null;
}
module.exports={highEntropyTokens,analyzeLineRel,normEvidence,shannon,hasJoin,isSqlJoin,SQL_MID,SINK_SQL,CMD,LOG,detectSbJoin};
