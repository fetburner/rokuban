package storagemaint

import (
	"github.com/fetburner/rokuban/internal/mediapublish"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
)

func mustTestDerivedPublishTarget(storeName string, objects objstore.Store, publisher store.DerivedMediaPublisher) *mediapublish.DerivedPublishTarget {
	target, err := mediapublish.NewDerivedPublishTarget(storeName, objects, publisher)
	if err != nil {
		panic(err)
	}
	return target
}
