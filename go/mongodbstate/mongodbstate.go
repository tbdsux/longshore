// Package mongodbstate keeps Longshore's upload state in MongoDB.
package mongodbstate

import (
	"context"
	"errors"
	"regexp"

	longshore "github.com/tbdsux/longshore/go"
	"github.com/tbdsux/longshore/go/internal/spec"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// operation is one entry of spec/mongodb.json.
type operation struct {
	Filter  bson.D
	Update  any
	Upsert  bool
	Delete  bool
	Sort    bson.D
	Columns []string
}

var operations = func() (found map[string]operation) {
	if err := bson.UnmarshalExtJSON(spec.MongoDBOperations, false, &found); err != nil {
		panic(err)
	}

	return found
}()

type state struct{ uploads *mongo.Collection }

// New returns a State that keeps everything in the longshore_uploads collection of db.
func New(db *mongo.Database) longshore.State { return state{db.Collection("longshore_uploads")} }

func (s state) Run(ctx context.Context, query string, args []any, dest ...any) (bool, error) {
	op := operations[query]

	doc, err := s.find(ctx, op, args).Raw()
	if errors.Is(err, mongo.ErrNoDocuments) {
		return false, nil
	}

	if err != nil {
		return false, err
	}

	for i, target := range dest[:min(len(dest), len(op.Columns))] {
		if err := doc.Lookup(op.Columns[i]).Unmarshal(target); err != nil {
			return false, err
		}
	}

	return true, nil
}

func (s state) find(ctx context.Context, op operation, args []any) *mongo.SingleResult {
	filter := fill(op.Filter, args)

	switch {
	case op.Delete:
		return s.uploads.FindOneAndDelete(ctx, filter)
	case op.Update == nil:
		return s.uploads.FindOne(ctx, filter)
	}

	change := options.FindOneAndUpdate().SetUpsert(op.Upsert)
	if op.Sort != nil {
		change.SetSort(op.Sort)
	}

	return s.uploads.FindOneAndUpdate(ctx, filter, fill(op.Update, args), change)
}

var parameter = regexp.MustCompile(`^\$\d$`)

// fill puts the arguments in the place of "$1", "$2" and so on.
func fill(template any, args []any) any {
	switch template := template.(type) {
	case string:
		if parameter.MatchString(template) {
			return args[template[1]-'1']
		}
	case bson.A:
		filled := make(bson.A, len(template))
		for i, item := range template {
			filled[i] = fill(item, args)
		}

		return filled
	case bson.D:
		filled := make(bson.D, len(template))
		for i, field := range template {
			filled[i] = bson.E{Key: field.Key, Value: fill(field.Value, args)}
		}

		return filled
	}

	return template
}
