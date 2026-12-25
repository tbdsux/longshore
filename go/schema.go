package longshore

import (
	"encoding"
	"encoding/json"
	"io"
	"reflect"
	"slices"
	"strings"
	"time"
)

// WriteSchema writes the longshore.json file that "npx longshore generate" turns into TypeScript.
func (h *Handler) WriteSchema(w io.Writer) error {
	routes := map[string]any{}
	for name, r := range h.routes {
		routes[name] = map[string]any{"input": r.input, "output": r.output}
	}

	encoder := json.NewEncoder(w)
	encoder.SetIndent("", "  ")

	return encoder.Encode(map[string]any{"longshore": 1, "routes": routes})
}

func schemaOf[T any]() map[string]any { return jsonSchema(reflect.TypeFor[T](), nil) }

// inputSchema is {} only for a route without input. One that takes anything exports true.
func inputSchema[I any]() any {
	schema := schemaOf[I]()
	if t := reflect.TypeFor[I](); len(schema) == 0 && (t.Kind() != reflect.Struct || t.NumField() > 0) {
		return true
	}

	return schema
}

// jsonSchema describes how encoding/json writes a type. An empty schema means anything.
func jsonSchema(t reflect.Type, parents []reflect.Type) map[string]any {
	is := func(name string) map[string]any { return map[string]any{"type": name} }
	nullable := func(schema map[string]any) map[string]any {
		return map[string]any{"anyOf": []any{schema, is("null")}}
	}
	implements := func(i reflect.Type) bool { return t.Implements(i) || reflect.PointerTo(t).Implements(i) }

	switch {
	case t == reflect.TypeFor[time.Time]():
		return map[string]any{"type": "string", "format": "date-time"}
	case t.Kind() == reflect.Pointer:
		return nullable(jsonSchema(t.Elem(), parents))
	case implements(reflect.TypeFor[json.Marshaler]()):
		return map[string]any{}
	case implements(reflect.TypeFor[encoding.TextMarshaler]()):
		return is("string")
	}

	switch t.Kind() {
	case reflect.Bool:
		return is("boolean")
	case reflect.String:
		return is("string")
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return is("integer")
	case reflect.Float32, reflect.Float64:
		return is("number")
	case reflect.Array:
		return map[string]any{"type": "array", "items": jsonSchema(t.Elem(), parents)}
	case reflect.Slice:
		// A nil slice or map is null in JSON.
		if t.Elem().Kind() == reflect.Uint8 {
			return nullable(is("string"))
		}

		return nullable(map[string]any{"type": "array", "items": jsonSchema(t.Elem(), parents)})
	case reflect.Map:
		return nullable(map[string]any{"type": "object", "additionalProperties": jsonSchema(t.Elem(), parents)})
	case reflect.Struct:
		// shortcut: a type that contains itself accepts anything at that point, until someone needs $defs.
		if slices.Contains(parents, t) {
			return map[string]any{}
		}

		properties, required := map[string]any{}, []string{}
		addFields(t, append(parents, t), properties, &required)

		if len(properties) == 0 {
			// Routes without input use struct{}, and the client may then leave the input out.
			return map[string]any{}
		}

		return map[string]any{"type": "object", "properties": properties, "required": required}
	}

	return map[string]any{}
}

func addFields(t reflect.Type, parents []reflect.Type, properties map[string]any, required *[]string) {
	type embed struct {
		t        reflect.Type
		optional bool
	}

	var embedded []embed

	for i := range t.NumField() {
		field := t.Field(i)
		tag := field.Tag.Get("json")

		name, options, _ := strings.Cut(tag, ",")
		if field.Anonymous && name == "" {
			inner := field.Type
			if inner.Kind() == reflect.Pointer {
				inner = inner.Elem()
			}

			if inner.Kind() == reflect.Struct && !slices.Contains(parents, inner) {
				// The fields of a nil pointer are left out.
				embedded = append(embedded, embed{inner, field.Type.Kind() == reflect.Pointer})

				continue
			}
		}

		if !field.IsExported() || tag == "-" {
			continue
		}

		if name == "" {
			name = field.Name
		}

		list := strings.Split(options, ",")

		schema := jsonSchema(field.Type, parents)
		if slices.Contains(list, "string") {
			schema = quoted(schema)
		}

		properties[name] = schema
		if !slices.Contains(list, "omitempty") && !slices.Contains(list, "omitzero") {
			*required = append(*required, name)
		}
	}

	// A field of the outer struct hides one with the same name in an embedded struct.
	for _, inner := range embedded {
		innerProperties, innerRequired := map[string]any{}, []string{}
		addFields(inner.t, append(parents, inner.t), innerProperties, &innerRequired)

		for name, schema := range innerProperties {
			if _, hidden := properties[name]; hidden {
				continue
			}

			properties[name] = schema
			if !inner.optional && slices.Contains(innerRequired, name) {
				*required = append(*required, name)
			}
		}
	}

	slices.Sort(*required)
}

// quoted applies the ",string" option, which only changes booleans, numbers and pointers to them.
func quoted(schema map[string]any) map[string]any {
	if options, ok := schema["anyOf"].([]any); ok {
		return map[string]any{"anyOf": []any{quoted(options[0].(map[string]any)), options[1]}}
	}

	switch schema["type"] {
	case "boolean", "integer", "number":
		return map[string]any{"type": "string"}
	}

	return schema
}
