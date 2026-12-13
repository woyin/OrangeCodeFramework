package analyzer

import (
	"go/ast"
	"go/token"
	"go/types"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/tools/go/packages"
)

func packageID(path string) string { return "package:serve:" + path }

func (g *graph) addPackage(pkg *packages.Package) {
	for _, issue := range pkg.Errors {
		g.addDiagnostic(issue)
	}
	id := packageID(pkg.PkgPath)
	for _, file := range pkg.Syntax {
		source, ok := g.location(pkg.Fset.PositionFor(file.Pos(), false))
		if !ok {
			continue
		}
		g.nodes[id] = node{ID: id, Kind: "package", Stack: "serve", Label: pkg.PkgPath}
		kind := "file"
		if strings.HasSuffix(source.Path, "_test.go") {
			kind = "test"
		}
		fileID := g.addFile(source, kind)
		g.connect(id, fileID, "owns", "resolved", source, "Selected Go package source")
		g.addImports(pkg, file, fileID)
		g.addDeclarations(pkg, file, fileID)
	}
}

func (g *graph) addImports(pkg *packages.Package, file *ast.File, fileID string) {
	for _, imp := range file.Imports {
		path, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			continue
		}
		source, ok := g.location(pkg.Fset.PositionFor(imp.Pos(), false))
		if !ok {
			continue
		}
		target := packageID(path)
		certainty := "resolved"
		switch {
		case g.packages[path]:
		case pkg.Imports[path] == nil || pkg.Imports[path].Types == nil || len(pkg.Imports[path].Errors) > 0 || !pkg.Imports[path].Types.Complete():
			target = g.external("unresolved-import:"+path, path)
			certainty = "unknown"
		default:
			target = g.external("import:"+path, path)
		}
		g.connect(fileID, target, "imports", certainty, source, "Go import "+path)
	}
}

func (g *graph) addDeclarations(pkg *packages.Package, file *ast.File, fileID string) {
	for _, item := range file.Decls {
		from := fileID
		switch decl := item.(type) {
		case *ast.FuncDecl:
			if id, found := g.symbol(pkg.Fset, pkg.TypesInfo.Defs[decl.Name]); found {
				source, _ := g.location(pkg.Fset.PositionFor(decl.Name.Pos(), false))
				g.connect(fileID, id, "owns", "resolved", source, "Go function declaration")
				from = id
			}
		case *ast.GenDecl:
			g.addDeclaredNames(pkg, decl, fileID)
		}
		g.addReferences(pkg, item, fileID, from)
	}
}

func (g *graph) addDeclaredNames(pkg *packages.Package, decl *ast.GenDecl, fileID string) {
	for _, spec := range decl.Specs {
		var names []*ast.Ident
		switch definition := spec.(type) {
		case *ast.TypeSpec:
			names = []*ast.Ident{definition.Name}
		case *ast.ValueSpec:
			names = definition.Names
		}
		for _, name := range names {
			if id, found := g.symbol(pkg.Fset, pkg.TypesInfo.Defs[name]); found {
				source, _ := g.location(pkg.Fset.PositionFor(name.Pos(), false))
				g.connect(fileID, id, "owns", "resolved", source, "Go package declaration")
			}
		}
	}
}

func (g *graph) symbol(fset *token.FileSet, object types.Object) (string, bool) {
	if object == nil || object.Pkg() == nil || object.Name() == "_" {
		return "", false
	}
	name := object.Name()
	if fn, ok := object.(*types.Func); ok {
		object = fn.Origin()
		if signature, ok := object.Type().(*types.Signature); ok && signature.Recv() != nil {
			receiver := types.Unalias(signature.Recv().Type())
			if pointer, ok := receiver.(*types.Pointer); ok {
				receiver = types.Unalias(pointer.Elem())
			}
			named, ok := receiver.(*types.Named)
			if !ok {
				return "", false
			}
			name = named.Obj().Name() + "." + name
		}
	} else if object.Parent() != object.Pkg().Scope() {
		return "", false
	}
	source, ok := g.location(fset.PositionFor(object.Pos(), false))
	if !ok {
		return "", false
	}
	source.Symbol = name
	if name == "init" {
		name += "@" + strconv.Itoa(source.Line) + ":" + strconv.Itoa(source.Column)
	}
	id := "symbol:" + source.Path + "#" + name
	g.nodes[id] = node{ID: id, Kind: "symbol", Stack: "serve", Label: name, Source: &source, Metadata: map[string]bool{"exported": object.Exported()}}
	return id, true
}

func (g *graph) addReferences(pkg *packages.Package, item ast.Decl, fileID, caller string) {
	ast.Inspect(item, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.CallExpr:
			g.addCall(pkg, n, caller)
		case *ast.Ident:
			object := pkg.TypesInfo.Uses[n]
			if object != nil && object.Pkg() != pkg.Types {
				if target, found := g.symbol(pkg.Fset, object); found {
					if src, ok := g.location(pkg.Fset.PositionFor(n.Pos(), false)); ok {
						g.connect(fileID, target, "imports", "resolved", src, "Go types resolved a reference across packages")
					}
				}
			}
		}
		return true
	})
}

func (g *graph) addCall(pkg *packages.Package, call *ast.CallExpr, caller string) {
	typ := pkg.TypesInfo.Types[call.Fun]
	if typ.IsType() || typ.IsBuiltin() {
		return
	}
	src, ok := g.location(pkg.Fset.PositionFor(call.Pos(), false))
	if !ok {
		return
	}
	object, bound := callObject(pkg.TypesInfo, call.Fun)
	target, certainty, reason := g.callTarget(pkg.Fset, object, bound)
	g.connect(caller, target, "calls", certainty, src, reason)
}

func callObject(info *types.Info, expression ast.Expr) (types.Object, *types.Selection) {
	switch expression := ast.Unparen(expression).(type) {
	case *ast.IndexExpr:
		if _, ok := info.Types[expression.X].Type.(*types.Signature); !ok {
			return nil, nil
		}
		return callObject(info, expression.X)
	case *ast.IndexListExpr:
		return callObject(info, expression.X)
	case *ast.Ident:
		return info.Uses[expression], nil
	case *ast.SelectorExpr:
		return info.Uses[expression.Sel], info.Selections[expression]
	default:
		return nil, nil
	}
}

func (g *graph) callTarget(fset *token.FileSet, object types.Object, selection *types.Selection) (string, string, string) {
	if selection != nil && types.IsInterface(selection.Recv()) {
		return g.external("interface-dispatch", "Go interface dispatch"), "unknown", "Dynamic interface receiver"
	}
	fn, ok := object.(*types.Func)
	if !ok {
		return g.external("function-value", "Go function value"), "unknown", "No statically named function target"
	}
	if fn.Pkg() != nil && fn.Pkg().Path() == "reflect" {
		return g.external("reflection", "Go reflection"), "unknown", "Reflection can invoke dynamic behavior"
	}
	if target, found := g.symbol(fset, fn); found {
		return target, "resolved", "Go types resolved the function declaration"
	}
	path := fn.FullName()
	return g.external("call:"+path, path), "resolved", "Named function outside the indexed workspace"
}

var sourcePosition = regexp.MustCompile(`^(.*):([0-9]+):([0-9]+)$`)

func (g *graph) addDiagnostic(issue packages.Error) {
	message := strings.ReplaceAll(issue.Msg, g.root+string(filepath.Separator), "")
	item := diagnostic{SchemaVersion: "1.1", Code: "OCF-GRAPH-GO-LOAD", Severity: "error", Category: "graph", Message: message, Evidence: []string{"go/packages"}}
	if match := sourcePosition.FindStringSubmatch(issue.Pos); len(match) == 4 {
		line, _ := strconv.Atoi(match[2])
		column, _ := strconv.Atoi(match[3])
		if source, ok := g.location(token.Position{Filename: match[1], Line: line, Column: column}); ok {
			item.Location = &source
		}
	}
	g.issues[diagnosticKey(item)] = item
}
