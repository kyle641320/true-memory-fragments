import java.io.*;import java.nio.charset.*;import java.nio.file.*;import java.security.*;import java.util.*;import javax.lang.model.element.*;import javax.lang.model.type.*;import javax.lang.model.util.*;import javax.tools.*;import com.sun.source.tree.*;import com.sun.source.util.*;
public final class TmfJavacFacts{
 static String e(String s){return s.replace("\\","\\\\").replace("\"","\\\"").replace("\n","\\n");} static String sh(byte[]b)throws Exception{var d=MessageDigest.getInstance("SHA-256").digest(b);var s=new StringBuilder();for(byte x:d)s.append(String.format("%02x",x));return s.toString();}
 static Elements elements;
 static String binary(TypeElement owner){return elements.getBinaryName(owner).toString();}
 static String d(TypeMirror t,Types ts){switch((t=ts.erasure(t)).getKind()){case BOOLEAN:return"Z";case BYTE:return"B";case SHORT:return"S";case INT:return"I";case LONG:return"J";case CHAR:return"C";case FLOAT:return"F";case DOUBLE:return"D";case VOID:return"V";case ARRAY:return"["+d(((ArrayType)t).getComponentType(),ts);default:var q=ts.erasure(t);if(q.getKind()==TypeKind.DECLARED)return"L"+binary((TypeElement)((DeclaredType)q).asElement()).replace('.','/')+";";return"Ljava/lang/Object;";}}
 static String md(ExecutableElement x,Types t){var b=new StringBuilder("(");for(var p:x.getParameters())b.append(d(p.asType(),t));return b.append(')').append(d(x.getReturnType(),t)).toString();}static String own(Element x){x=x.getEnclosingElement();return x instanceof TypeElement?binary((TypeElement)x):x.toString();}static String sym(ExecutableElement x,Types t){return"java:"+own(x)+"#"+x.getSimpleName()+md(x,t);}
 static String fact(String k,ExecutableElement s,ExecutableElement t,long a,long b,LineMap lm,Types ts){return"{\"kind\":\""+k+"\",\"source_symbol\":\""+e(sym(s,ts))+"\",\"target_symbol\":\""+e(sym(t,ts))+"\",\"source_owner\":\""+e(own(s))+"\",\"source_descriptor\":\""+e(md(s,ts))+"\",\"target_owner\":\""+e(own(t))+"\",\"target_descriptor\":\""+e(md(t,ts))+"\",\"anchor\":{\"start_offset\":"+a+",\"end_offset\":"+b+"},\"range\":{\"start_line\":"+(lm.getLineNumber(a)-1)+",\"start_column\":"+(lm.getColumnNumber(a)-1)+",\"end_line\":"+(lm.getLineNumber(b)-1)+",\"end_column\":"+(lm.getColumnNumber(b)-1)+"}}";}
 public static void main(String[]a)throws Exception{Path root=Paths.get(a[0]).toAbsolutePath();String cp=a[1];List<File> files=new ArrayList<>();for(int i=2;i<a.length;i++)files.add(root.resolve(a[i]).toFile());var c=ToolProvider.getSystemJavaCompiler();var dg=new DiagnosticCollector<JavaFileObject>();var fm=c.getStandardFileManager(null,Locale.ROOT,StandardCharsets.UTF_8);var task=(JavacTask)c.getTask(null,fm,dg,new ArrayList<>(cp.isEmpty()?List.of("-proc:none","-Xlint:none"):List.of("-proc:none","-Xlint:none","-classpath",cp)),null,fm.getJavaFileObjectsFromFiles(files));var units=task.parse();task.analyze();if(dg.getDiagnostics().stream().anyMatch(x->x.getKind()==Diagnostic.Kind.ERROR))throw new IllegalStateException("javac attribution failed: "+dg.getDiagnostics());var tr=Trees.instance(task);var ts=task.getTypes();var es=task.getElements();elements=es;var ps=tr.getSourcePositions();List<String> docs=new ArrayList<>();for(var u:units){Path src=Paths.get(u.getSourceFile().toUri());String rel=root.relativize(src).toString().replace(File.separatorChar,'/');List<String> fs=new ArrayList<>();new TreePathScanner<Void,Void>(){
 final Map<Tree,String> methodHashes = new IdentityHashMap<>();
 String treeHash(Tree tree) {
  try { return sh(tree.toString().getBytes(StandardCharsets.UTF_8)); }
  catch (Exception err) { throw new IllegalStateException(err); }
 }
 // Only a fresh, comparator-free local has a statically known ordering.
final Map<Element, ExecutableElement> natural = new HashMap<>();
ExecutableElement ordering(TypeMirror created) {
    if (!(created instanceof DeclaredType dt) || dt.getTypeArguments().isEmpty()) return null;
    String raw = ts.erasure(dt).toString();
    if (!raw.equals("java.util.TreeSet") && !raw.equals("java.util.TreeMap")) return null;
    if (!(dt.getTypeArguments().get(0) instanceof DeclaredType key)) return null;
    var comparable = es.getTypeElement("java.lang.Comparable");
    if (!ts.isSubtype(ts.erasure(key), ts.erasure(comparable.asType()))) return null;
    var keyClass = (TypeElement)key.asElement();
    for (var m : comparable.getEnclosedElements()) {
        if (!(m instanceof ExecutableElement base) || !m.getSimpleName().contentEquals("compareTo")) continue;
        for (var cand : es.getAllMembers(keyClass)) {
            if (cand instanceof ExecutableElement impl && es.overrides(impl, base, keyClass)) return impl;
        }
    }
    return null;
}
public Void visitVariable(VariableTree v, Void z) {
    var sym = tr.getElement(getCurrentPath());
    if (sym != null && sym.getKind()==ElementKind.LOCAL_VARIABLE &&
        v.getInitializer() instanceof NewClassTree init && init.getArguments().isEmpty() && init.getClassBody()==null) {
        var impl = ordering(tr.getTypeMirror(new TreePath(getCurrentPath(), init)));
        if (impl!=null) natural.put(sym, impl);
    }
    return super.visitVariable(v,z);
}
public Void visitAssignment(AssignmentTree a, Void z) {
    natural.remove(tr.getElement(new TreePath(getCurrentPath(),a.getVariable())));
    return super.visitAssignment(a,z);
}
String withUse(String fact, Tree method, Tree invocation) {
  String context = methodHashes.computeIfAbsent(method, this::treeHash);
  return fact.substring(0, fact.length()-1) + ",\"consumer_hash\":\"" + context +
      "\",\"expression_hash\":\"" + treeHash(invocation) + "\"}";
 }
 private void invocation(Tree tree){
 var called=tr.getElement(getCurrentPath());
 TreePath enclosing=getCurrentPath();
 while(enclosing!=null && !(enclosing.getLeaf() instanceof MethodTree)) enclosing=enclosing.getParentPath();
 var caller=enclosing==null?null:tr.getElement(enclosing);
 long start=ps.getStartPosition(u,tree),end=ps.getEndPosition(u,tree);
 if(caller instanceof ExecutableElement from && called instanceof ExecutableElement to && start>=0 && end>start)
  fs.add(withUse(fact("call",from,to,start,end,u.getLineMap(),ts),enclosing.getLeaf(),tree));
}
public Void visitNewClass(NewClassTree n,Void z){invocation(n);return super.visitNewClass(n,z);}
public Void visitMemberReference(MemberReferenceTree n,Void z){invocation(n);return super.visitMemberReference(n,z);}
public Void visitMethodInvocation(MethodInvocationTree n,Void z){var x=tr.getElement(getCurrentPath());TreePath p=getCurrentPath();while(p!=null&&!(p.getLeaf() instanceof MethodTree))p=p.getParentPath();var s=p==null?null:tr.getElement(p);long q=ps.getStartPosition(u,n),r=ps.getEndPosition(u,n);if(x instanceof ExecutableElement&&s instanceof ExecutableElement&&q>=0&&r>q){
 String call=fact("call",(ExecutableElement)s,(ExecutableElement)x,q,r,u.getLineMap(),ts);
 if(n.getMethodSelect() instanceof MemberSelectTree select){
  TreePath expression=TreePath.getPath(u,select.getExpression());
  if (expression!=null && !natural.isEmpty()) {
        var cmp = natural.get(tr.getElement(expression));
        String op = select.getIdentifier().toString();
        if (cmp!=null && ((op.equals("add") && n.getArguments().size()==1) ||
                ((op.equals("put") || op.equals("putIfAbsent")) && n.getArguments().size()==2))) {
            fs.add(withUse(fact("call",(ExecutableElement)s,cmp,q,r,u.getLineMap(),ts),p.getLeaf(),n));
        }
    }
    TypeMirror receiver=expression==null?null:tr.getTypeMirror(expression);
  if(receiver!=null && receiver.getKind()==TypeKind.DECLARED){
   String type=ts.erasure(receiver).toString();
   call=call.substring(0,call.length()-1)+",\"receiver_type\":\""+e(type)+"\"}";
  }
 }
 fs.add(withUse(call,p.getLeaf(),n));
}return super.visitMethodInvocation(n,z);}public Void visitMethod(MethodTree n,Void z){var x=tr.getElement(getCurrentPath());if(x instanceof ExecutableElement){var m=(ExecutableElement)x;var owner=(TypeElement)m.getEnclosingElement();for(var sup:ts.directSupertypes(owner.asType())){var se=(TypeElement)ts.asElement(sup);if(se!=null)for(var cand:es.getAllMembers(se))if(cand instanceof ExecutableElement&&es.overrides(m,(ExecutableElement)cand,owner)){long q=ps.getStartPosition(u,n),r=ps.getEndPosition(u,n);if(q>=0&&r>q)fs.add(fact("overrides",m,(ExecutableElement)cand,q,r,u.getLineMap(),ts));}}}return super.visitMethod(n,z);}}.scan(u,null);Collections.sort(fs);docs.add("{\"format\":\"tmf.java-semantic-facts.v1\",\"path\":\""+e(rel)+"\",\"provider\":\"jdk-javac-api\",\"provider_version\":\"2\",\"tool\":\"javac\",\"tool_version\":\""+e(System.getProperty("java.version"))+"\",\"content_sha256\":\""+sh(Files.readAllBytes(src))+"\",\"facts\":["+String.join(",",fs)+"]}");}System.out.print("{\"format\":\"tmf.java-semantic-facts-batch.v1\",\"source_hashes\":{"+joinHashes(root,a)+"},\"documents\":["+String.join(",",docs)+"]}");}
 static String joinHashes(Path root,String[]a)throws Exception{List<String>x=new ArrayList<>();for(int i=2;i<a.length;i++){String p=a[i].replace(File.separatorChar,'/');x.add("\""+e(p)+"\":\""+sh(Files.readAllBytes(root.resolve(a[i])))+"\"");}Collections.sort(x);return String.join(",",x);}
}
