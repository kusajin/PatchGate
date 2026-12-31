'use strict';
// fixture 最小 git 仓生成器：根目录永远在 galamoth 仓之外（默认系统临时目录）
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

const ROOT = process.env.GALAMOTH_FIXTURE_ROOT || path.join(os.tmpdir(), 'galamoth-fixtures');
function g(c, d) {
  execSync(c, { cwd: d, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*',
    GIT_CONFIG_KEY_1: 'user.email', GIT_CONFIG_VALUE_1: 't@t',
    GIT_CONFIG_KEY_2: 'user.name', GIT_CONFIG_VALUE_2: 't',
    GIT_CONFIG_KEY_3: 'core.autocrlf', GIT_CONFIG_VALUE_3: 'false' } });
}
function mk(name, files, opts) {
  opts = opts || {};
  const d = path.join(ROOT, name);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d, { recursive: true });
  if (opts.git !== false) g('git init -q -b main', d);
  for (const rel of Object.keys(files)) {
    const p = path.join(d, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, files[rel]);
  }
  for (const s of (opts.symlinks || [])) {
    const p = path.join(d, s[0]);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    try { fs.symlinkSync(s[1], p); } catch (e) {}
  }
  if (opts.git === false) return d;
  g('git add -A', d);
  try { g('git commit -q -m init', d); } catch (e) {}
  return d;
}
const J = (cls, body) => `package com.x; import java.sql.*;\npublic class ${cls} { public void f(Statement stmt,String id) throws SQLException { ${body} } }\n`;
const SINK = J('UserDao', 'stmt.executeQuery("SELECT * FROM u WHERE id=" + id);');
const SINK2 = J('NoTestDao', 'stmt.execute("DELETE FROM u WHERE id=" + id + "");');
const TESTJ = 'package com.x; import org.junit.Test; import static org.junit.Assert.*;\npublic class UserDaoTest { @Test public void t(){ assertTrue(true); new UserDao(); } }\n';
const FLAKYDAO = 'package com.x; import java.sql.Statement; import org.junit.Test; import static org.junit.Assert.*;\npublic class FlakyDaoTest { @Test public void t() throws Exception { Statement s=null; s.execute("SELECT * FROM u WHERE id="+System.currentTimeMillis()); assertThrows(Exception.class,()->{throw new Exception();}); } }\n';
const POM_LOG4J = '<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>a</artifactId><version>1</version><dependencies><dependency><groupId>org.apache.logging.log4j</groupId><artifactId>log4j-core</artifactId><version>2.14.1</version></dependency></dependencies></project>\n';

function gen() {
  mk('clean', { 'pom.xml': POM_LOG4J, 'src/main/java/com/x/Config.java': 'package com.x;\npublic class Config { String password = "root123"; }\n',
    'src/main/java/com/x/UserDao.java': SINK, 'src/main/java/com/x/NoTestDao.java': SINK2, 'src/test/java/com/x/UserDaoTest.java': TESTJ });
  mk('notest', { 'src/main/java/com/x/UserDao.java': SINK });
  mk('flaky', { 'src/test/java/com/x/FlakyDaoTest.java': FLAKYDAO });
  mk('sym', { 'src/main/java/com/x/Keep.java': 'package com.x;public class Keep{}\n' }, { symlinks: [['src/main/java/x.java', '/etc/passwd']] });
  mk('antrun', { 'pom.xml': '<project><build><plugins><plugin><artifactId>maven-antrun-plugin</artifactId></plugin></plugins></build></project>\n' });
  mk('filter', { '.gitattributes': '*.java filter=evil\n' });
  mk('hook', { 'a.txt': 'hi\n' });
  try { fs.writeFileSync(path.join(ROOT, 'hook', '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho x\n'); } catch (e) {}
  mk('rootlevel', { 'Config.java': 'public class Config {\n  private String pwd = "root123";\n}\n', 'src/main/java/com/x/Keep.java': 'package com.x;public class Keep{}\n' });
  mk('rootmulti', { 'UserDao.java': 'import java.sql.*;\npublic class UserDao {\n  public void f(String name) throws Exception {\n    String sql = "SELECT * FROM users WHERE name=\'" + name + "\'";\n    Statement stmt = conn.createStatement();\n    stmt.execute(sql);\n  }\n}\n', 'src/main/java/com/x/Keep.java': 'package com.x;public class Keep{}\n' });
  mk('rootmultiClean', { 'Safe.java': 'import java.sql.*;\npublic class Safe {\n  public void f(String name) throws Exception {\n    String q = "hello";\n    Statement stmt = conn.createStatement();\n    stmt.execute(q);\n  }\n}\n' });
  mk('dirty', { 'a.java': 'ok\n' });
  try { fs.writeFileSync(path.join(ROOT, 'dirty', 'b.java'), 'untracked\n'); } catch (e) {}
  mk('nongit', { 'a.java': 'ok\n' }, { git: false });
  return { clean: ROOT + '/clean', notest: ROOT + '/notest', flaky: ROOT + '/flaky', sym: ROOT + '/sym', antrun: ROOT + '/antrun', filter: ROOT + '/filter', hook: ROOT + '/hook', rootlevel: ROOT + '/rootlevel', rootmulti: ROOT + '/rootmulti', rootmultiClean: ROOT + '/rootmultiClean', dirty: ROOT + '/dirty', nongit: ROOT + '/nongit' };
}
module.exports = { gen, ROOT, ENV: process.env };
