package mediapublish_test

import (
	"testing"

	"github.com/fetburner/rokuban/internal/mediapublish"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
)

type targetTestObjectStore struct{ objstore.Store }
type targetTestPublisher struct{ store.DerivedMediaPublisher }

func TestNewDerivedPublishTargetAllowsExplicitAbsence(t *testing.T) {
	target, err := mediapublish.NewDerivedPublishTarget("", nil, nil)
	if err != nil {
		t.Fatalf("NewDerivedPublishTarget(empty): %v", err)
	}
	if target != nil {
		t.Fatalf("absent target = %#v, want nil", target)
	}
}

func TestNewDerivedPublishTargetRejectsPartialTargets(t *testing.T) {
	objects := &targetTestObjectStore{}
	publisher := &targetTestPublisher{}
	var typedNilObjects *targetTestObjectStore
	var typedNilPublisher *targetTestPublisher
	tests := []struct {
		name      string
		storeName string
		objects   objstore.Store
		publisher store.DerivedMediaPublisher
	}{
		{name: "missing store name", objects: objects, publisher: publisher},
		{name: "missing object store", storeName: "archive", publisher: publisher},
		{name: "missing publisher", storeName: "archive", objects: objects},
		{name: "typed nil object store", storeName: "archive", objects: typedNilObjects, publisher: publisher},
		{name: "typed nil publisher", storeName: "archive", objects: objects, publisher: typedNilPublisher},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if target, err := mediapublish.NewDerivedPublishTarget(tt.storeName, tt.objects, tt.publisher); err == nil || target != nil {
				t.Fatalf("NewDerivedPublishTarget() = (%#v, %v), want nil target and error", target, err)
			}
		})
	}
}

func TestNewDerivedPublishTargetRetainsOutputIdentity(t *testing.T) {
	objects := &targetTestObjectStore{}
	publisher := &targetTestPublisher{}
	target, err := mediapublish.NewDerivedPublishTarget("archive", objects, publisher)
	if err != nil {
		t.Fatalf("NewDerivedPublishTarget(): %v", err)
	}
	if target.StoreName() != "archive" || target.Objects() != objects || target.Publisher() != publisher {
		t.Fatalf("target accessors = (%q, %T, %T), want configured output identity", target.StoreName(), target.Objects(), target.Publisher())
	}
}
