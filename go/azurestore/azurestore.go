// Package azurestore stores Longshore's files in Azure Blob Storage.
package azurestore

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"

	"github.com/Azure/azure-sdk-for-go/sdk/azcore"
	"github.com/Azure/azure-sdk-for-go/sdk/azcore/streaming"
	"github.com/Azure/azure-sdk-for-go/sdk/azcore/to"
	"github.com/Azure/azure-sdk-for-go/sdk/storage/azblob/blob"
	"github.com/Azure/azure-sdk-for-go/sdk/storage/azblob/bloberror"
	"github.com/Azure/azure-sdk-for-go/sdk/storage/azblob/blockblob"
	"github.com/Azure/azure-sdk-for-go/sdk/storage/azblob/container"
	longshore "github.com/tbdsux/longshore/go"
)

type store struct{ container *container.Client }

// New returns a Store that writes to a container.
func New(client *container.Client) longshore.Store { return store{client} }

// unlessComplete keeps a finished file as it is when an upload is completed again or aborted too late.
var unlessComplete = &blob.AccessConditions{
	ModifiedAccessConditions: &blob.ModifiedAccessConditions{IfNoneMatch: to.Ptr(azcore.ETagAny)},
}

// Create returns the content type. Azure has nothing to start, but needs the content type at the end.
func (s store) Create(_ context.Context, _, contentType string) (string, error) {
	return contentType, nil
}

func (s store) PutPart(ctx context.Context, key, _ string, number int32, body []byte) (string, error) {
	id := fmt.Sprintf("%05d", number)
	_, err := s.container.NewBlockBlobClient(key).StageBlock(ctx, blockID(id), streaming.NopCloser(bytes.NewReader(body)), nil)

	return id, err
}

func (s store) Complete(ctx context.Context, key, multipartID string, parts []longshore.Part) error {
	ids := make([]string, len(parts))
	for i, part := range parts {
		ids[i] = blockID(part.ETag)
	}

	_, err := s.container.NewBlockBlobClient(key).CommitBlockList(ctx, ids, &blockblob.CommitBlockListOptions{
		HTTPHeaders:      &blob.HTTPHeaders{BlobContentType: &multipartID},
		AccessConditions: unlessComplete,
	})

	return ignore(err, bloberror.BlobAlreadyExists, bloberror.InvalidBlockList)
}

func (s store) Size(ctx context.Context, key string) (int64, error) {
	properties, err := s.container.NewBlockBlobClient(key).GetProperties(ctx, nil)
	if bloberror.HasCode(err, bloberror.BlobNotFound) {
		return -1, nil
	}

	if err != nil {
		return 0, err
	}

	return *properties.ContentLength, nil
}

// Abort commits an empty file and deletes it. Only a commit drops uncommitted blocks before their week is over.
func (s store) Abort(ctx context.Context, key, _ string) error {
	_, err := s.container.NewBlockBlobClient(key).CommitBlockList(ctx, nil, &blockblob.CommitBlockListOptions{AccessConditions: unlessComplete})
	if err != nil {
		return ignore(err, bloberror.BlobAlreadyExists)
	}

	return s.Delete(ctx, key)
}

func (s store) Delete(ctx context.Context, key string) error {
	_, err := s.container.NewBlockBlobClient(key).Delete(ctx, nil)

	return ignore(err, bloberror.BlobNotFound)
}

func blockID(id string) string { return base64.StdEncoding.EncodeToString([]byte(id)) }

func ignore(err error, codes ...bloberror.Code) error {
	if bloberror.HasCode(err, codes...) {
		return nil
	}

	return err
}
