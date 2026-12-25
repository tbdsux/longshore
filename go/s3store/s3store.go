// Package s3store stores Longshore's files in S3.
package s3store

import (
	"bytes"
	"context"
	"errors"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"
	longshore "github.com/tbdsux/longshore/go"
)

type store struct {
	client *s3.Client
	bucket *string
}

// New returns a Store that writes to bucket.
func New(client *s3.Client, bucket string) longshore.Store { return store{client, &bucket} }

// Checksum defaults differ between AWS SDKs, and S3 refuses to mix them within one upload.
func plain(o *s3.Options) {
	o.RequestChecksumCalculation = aws.RequestChecksumCalculationWhenRequired
}

func (s store) Create(ctx context.Context, key, contentType string) (string, error) {
	out, err := s.client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{Bucket: s.bucket, Key: &key, ContentType: &contentType}, plain)
	if err != nil {
		return "", err
	}

	return *out.UploadId, nil
}

func (s store) PutPart(ctx context.Context, key, multipartID string, number int32, body []byte) (string, error) {
	out, err := s.client.UploadPart(ctx, &s3.UploadPartInput{
		Bucket: s.bucket, Key: &key, UploadId: &multipartID, PartNumber: &number, Body: bytes.NewReader(body),
	}, plain)
	if err != nil {
		return "", err
	}

	return *out.ETag, nil
}

func (s store) Complete(ctx context.Context, key, multipartID string, parts []longshore.Part) error {
	completed := make([]types.CompletedPart, len(parts))
	for i := range parts {
		completed[i] = types.CompletedPart{PartNumber: &parts[i].Number, ETag: &parts[i].ETag}
	}

	err := s.complete(ctx, key, multipartID, completed)
	// A late copy replaced a part. With a KMS key, even the same bytes get another ETag.
	if failure, ok := errors.AsType[smithy.APIError](err); ok && failure.ErrorCode() == "InvalidPart" {
		if completed, err = s.currentParts(ctx, key, multipartID); err == nil {
			err = s.complete(ctx, key, multipartID, completed)
		}
	}

	return ignoreGone(err)
}

func (s store) complete(ctx context.Context, key, multipartID string, parts []types.CompletedPart) error {
	_, err := s.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
		Bucket: s.bucket, Key: &key, UploadId: &multipartID, MultipartUpload: &types.CompletedMultipartUpload{Parts: parts},
	}, plain)

	return err
}

func (s store) currentParts(ctx context.Context, key, multipartID string) ([]types.CompletedPart, error) {
	var parts []types.CompletedPart

	pages := s3.NewListPartsPaginator(s.client, &s3.ListPartsInput{Bucket: s.bucket, Key: &key, UploadId: &multipartID})
	for pages.HasMorePages() {
		page, err := pages.NextPage(ctx, plain)
		if err != nil {
			return nil, err
		}

		for _, part := range page.Parts {
			parts = append(parts, types.CompletedPart{PartNumber: part.PartNumber, ETag: part.ETag})
		}
	}

	return parts, nil
}

func (s store) Size(ctx context.Context, key string) (int64, error) {
	out, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: s.bucket, Key: &key}, plain)
	if _, missing := errors.AsType[*types.NotFound](err); missing {
		return -1, nil
	}

	if err != nil {
		return 0, err
	}

	return *out.ContentLength, nil
}

func (s store) Abort(ctx context.Context, key, multipartID string) error {
	_, err := s.client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{Bucket: s.bucket, Key: &key, UploadId: &multipartID}, plain)

	return ignoreGone(err)
}

func (s store) Delete(ctx context.Context, key string) error {
	_, err := s.client.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: s.bucket, Key: &key}, plain)

	return err
}

func ignoreGone(err error) error {
	if _, gone := errors.AsType[*types.NoSuchUpload](err); gone {
		return nil
	}

	return err
}
