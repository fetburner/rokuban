package encode

import (
	"github.com/fetburner/rokuban/internal/mediapublish"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
)

type testDerivedPublishPublisher struct{ store.DerivedMediaPublisher }

func mustTestDerivedPublishTarget(storeName string, objects objstore.Store, publisher store.DerivedMediaPublisher) *mediapublish.DerivedPublishTarget {
	if publisher == nil {
		publisher = &testDerivedPublishPublisher{}
	}
	target, err := mediapublish.NewDerivedPublishTarget(storeName, objects, publisher)
	if err != nil {
		panic(err)
	}
	return target
}
