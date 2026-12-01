package mediapublish_test

import (
	"github.com/fetburner/rokuban/internal/mediapublish"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
)

func mustTestDerivedPublishTarget(objects objstore.Store, publisher store.DerivedMediaPublisher) *mediapublish.DerivedPublishTarget {
	target, err := mediapublish.NewDerivedPublishTarget("test-store", objects, publisher)
	if err != nil {
		panic(err)
	}
	return target
}
