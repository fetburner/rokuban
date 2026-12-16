package pgstore

// Diagnostic-only bridge for the E20-5 disposable benchmark. Not for shipment.
import (
    "context"
    "fmt"
    "strings"

    "github.com/jackc/pgx/v5"

    "github.com/fetburner/rokuban/internal/store"
)

func ProbeE202564ShelvesSQL(f store.RecordingFilter, name string, scoped bool) (string, []any, error) {
    sql,args := buildRecordingShelvesQuery(f,name)
    if !scoped { return sql,args,nil }
    const oldPrefix = `
WITH playable_assets AS (
    SELECT DISTINCT ma.recording_id
    FROM media_assets ma
    JOIN LATERAL active_media_asset_copies(ma.id, $1::text) c ON true
    WHERE ma.kind IN ('original', 'encoded')
),
watched_events AS MATERIALIZED (`
    const oldJoin = `LEFT JOIN playable_assets pa ON pa.recording_id = r.id`
    const newJoin = `LEFT JOIN LATERAL (
        SELECT ma.recording_id
        FROM media_assets ma
        JOIN LATERAL active_media_asset_copies(ma.id, $1::text) c ON true
        WHERE ma.recording_id = r.id
          AND ma.kind IN ('original', 'encoded')
        LIMIT 1
    ) pa ON true`
    if strings.Count(sql,oldPrefix)!=1 || strings.Count(sql,oldJoin)!=1 {
        return "",nil,fmt.Errorf("current shelf SQL shape changed")
    }
    sql=strings.Replace(sql,oldPrefix,"\nWITH watched_events AS MATERIALIZED (",1)
    return strings.Replace(sql,oldJoin,newJoin,1),args,nil
}

func (s *Recordings) ProbeE202564Shelves(ctx context.Context, f store.RecordingFilter, scoped bool) ([]store.RecordingShelf,error) {
    sql,args,err:=ProbeE202564ShelvesSQL(f,s.storeName,scoped)
    if err!=nil{return nil,err}
    rows,err:=s.pool.Query(ctx,sql,append([]any{pgx.QueryExecModeExec},args...)...)
    if err!=nil{return nil,err}
    defer rows.Close()
    out:=make([]store.RecordingShelf,0)
    for rows.Next(){
        var shelf store.RecordingShelf
        if err:=rows.Scan(&shelf.Value,&shelf.Title,&shelf.Count,&shelf.PlayableCount,
           &shelf.UnwatchedCount,&shelf.LatestStartAt,&shelf.RepresentativeID); err!=nil {
            return nil,err
        }
        out=append(out,shelf)
    }
    return out,rows.Err()
}
