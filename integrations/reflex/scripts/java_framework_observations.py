"""Recognize framework-mediated relationships only from the observed consumer and installed dependency."""
import re


def method_part(symbol):return symbol.partition('#')[2].partition('(')[0]

def class_part(symbol):return symbol.partition('#')[0].removeprefix('java:')

def class_ref(source,name):
    if '.' in name:return name
    found=re.findall(r'\bimport\s+([\w.]+\.'+re.escape(name)+r')\s*;',source)
    return found[0] if len(found)==1 else None

def body_of(source,call):
    a=call['anchor']; raw=source.encode('utf-16-le');return raw[2*a['start_offset']:2*a['end_offset']].decode('utf-16-le')

def instructions(methods,name):
    return '\n'.join(x for (n,_),ops in methods.items() if n==name for x in ops)

def getters(methods):
    return sorted(n+d for n,d in methods if (re.fullmatch(r'get[A-Z]\w*',n) and d.startswith('()') and not d.endswith('V')) or (re.fullmatch(r'is[A-Z]\w*',n) and d=='()Z'))

def framework_edges(source,task,cls,old,table,calls,cp,add,javap,binary_methods):
    short=cls.rsplit('.',1)[-1]
    comments=' '.join(re.findall(r'//[^\n]*|/\*.*?\*/',source,re.S))
    attributed=re.search(r'(?i)\b(?:match(?:es)?|mirror(?:s)?|replicat(?:e|es)|follow(?:s)?)\b[^.\n]{0,110}\b'+re.escape(short)+r'\b',comments)
    if attributed:
        constructors=set(re.findall(r'\bnew\s+([\w$]+)\s*\(',source))
        for n,body in table:
            if not constructors.intersection(re.findall(r'\bnew\s+([\w$]+)\s*\(',body)):continue
            hits=[c for c in calls if re.search(r'\.'+re.escape(method_part(c['target_symbol']))+r'\s*\(',body)]
            if len({c['target_symbol'] for c in hits})>=2:
                for call in hits:add(call,n.qualname.split('.')[-1],'attributed implementation')
    for call in calls:
        target=call['target_symbol'];api=class_part(target); name=method_part(target); site=body_of(source,call)
        if api=='io.prometheus.client.CollectorRegistry' and name=='getSampleValue':
            query=re.search(r'getSampleValue\s*\(\s*"([\w:]+)"\s*,\s*new\s+String\s*\[\s*\]\s*\{\s*"([\w]+)"\s*\}',site)
            if not query or not re.search(r'\b'+re.escape(short)+r'\b',task) or any(not re.search(r'\b'+re.escape(q)+r'\b',task) for q in query.groups()):continue
            registry=instructions(binary_methods(cp,api),'getSampleValue');family=javap(cp,cls)
            if not all(x in registry for x in ('samples','Sample.name','labelNames')) or 'MetricFamilySamples' not in family:continue
            for n,body in table:
                if re.search(r'\bnew\s+Sample\s*\(\s*(?:this\.)?name\s*,\s*(?:this\.)?labelNames\s*,\s*labelValues\b',body):add(call,n.qualname.split('.')[-1],'declared producer and matching labeled registry lookup')
        if api=='com.fasterxml.jackson.databind.ObjectMapper' and name=='writeValueAsString':
            arg=re.search(r'writeValueAsString\(\s*(\w+)\s*\)',site)
            if not arg:continue
            sinks=[c for c in calls if c['source_symbol']==call['source_symbol'] and body_of(source,c).lstrip().startswith(arg[1]+'.') and ('L'+cls.replace('.','/')+';') in c['target_descriptor'].split(')')[0] and re.search(r'\bnew\s+'+re.escape(short)+r'\s*\(',body_of(source,c))]
            if sinks and not re.search(r'(?:disable|configure)\s*\([^)]*AUTO_DETECT_(?:IS_)?GETTERS',source):
                add(call,None,'serialized bean getter surface',shape={'getters':getters(binary_methods(cp,cls))})
        if api in ('javax.xml.bind.Unmarshaller','jakarta.xml.bind.Unmarshaller') and name=='unmarshal':
            roots=[c for c in calls if c['source_symbol']==call['source_symbol'] and method_part(c['target_symbol'])=='newInstance' and class_part(c['target_symbol'])==api.rsplit('.',1)[0]+'.JAXBContext'];
            for root in roots:
                arg=re.search(r'newInstance\(\s*([\w.]+)\.class\s*\)',body_of(source,root)); model=class_ref(source,arg[1]) if arg else None
                if not model:continue
                info=javap(cp,model,True);pkg=javap(cp,model.rsplit('.',1)[0]+'.package-info',True)
                if 'elementFormDefault=' in pkg and 'QUALIFIED' in pkg:continue
                namespace=re.search(r'\.XmlRootElement\(\s*[^)]*?namespace="([^"\n]+)"',info)
                children=re.findall(r'\.XmlElement\(([^)]*)\)',info)
                if not namespace or not any('name=' in ch and ('namespace=' not in ch or 'namespace=""' in ch) for ch in children):continue
                if not any(c['source_symbol']==call['source_symbol'] and class_part(c['target_symbol'])==model and method_part(c['target_symbol']).startswith('get') for c in calls):continue
                loader=cls.rpartition('.unmarshaller.')[0]
                if not loader:continue
                impl=instructions(binary_methods(cp,loader+'.ClassBeanInfoImpl'),'getLoader');dispatch=instructions(binary_methods(cp,loader+'.unmarshaller.UnmarshallingContext'),'_startElement')
                if cls.replace('.','/')+'."<init>"' not in impl or 'Loader.childElement:' not in dispatch:continue
                for n,body in table:
                    if '.getTypeNames()' in body and 'getNamespaceURI()' in body and len(re.findall(r'\.get\([^,]+,\s*\w+\.local\)',body))>=2:
                        add(call,n.qualname.split('.')[-1],'JAXB qualified root and unqualified child fallback')
        if api=='com.fasterxml.jackson.databind.ObjectMapper' and name=='readValue':
            arg=re.search(r',\s*(\w+)\.class\s*\)',site)
            if not arg:continue
            bean=re.search(r'\bclass\s+'+re.escape(arg[1])+r'\b[^{}]*\{([^{}]*)\}',source)
            if not bean:continue
            for match in re.finditer(r'\bMap\s*<\s*(?:java\.lang\.)?String\s*,\s*([\w.]+)\s*>\s*(\w+)',bean[1]):
                value,field=match.groups(); mixins=[c for c in calls if class_part(c['target_symbol'])==api and method_part(c['target_symbol'])=='addMixIn' and re.search(r'\(\s*'+re.escape(value)+r'\.class\s*,\s*\w+\.class\s*\)',body_of(source,c))];
                if not mixins or not re.search(r'\.'+re.escape(field)+r'\s*\.get\(',source):continue
                used={c['target_symbol'] for c in calls if c['source_symbol']==call['source_symbol']};factory='com.fasterxml.jackson.databind.deser.BasicDeserializerFactory';props=binary_methods(cp,factory)
                if not any(m['source_symbol'] in used for m in mixins):continue
                if 'JsonTypeInfo' not in source or 'JsonTypeResolver' not in source:continue
                flow=instructions(props,'createMapDeserializer');finder=instructions(props,'findTypeDeserializer');config=instructions(binary_methods(cp,'com.fasterxml.jackson.databind.cfg.MapperConfig'),'introspectClassAnnotations');cfg2=instructions(binary_methods(cp,'com.fasterxml.jackson.databind.cfg.MapperConfigBase'),'introspectClassAnnotations')
                if not ('getContentType:' in flow and 'findTypeDeserializer:' in flow and 'introspectClassAnnotations:' in finder and 'forClassAnnotations:' in config+cfg2):continue
                introspection=[b for n,b in table if n.qualname.endswith('.forClassAnnotations')];
                if not introspection:continue
                for n,body in table:
                    method=n.qualname.split('.')[-1]
                    if 'getRawClass()' in body and re.search(r'\b'+re.escape(method)+r'\s*\(',introspection[0]):add(call,method,'Jackson map content mix-in descriptor lookup')
