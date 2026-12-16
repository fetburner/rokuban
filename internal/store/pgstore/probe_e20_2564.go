package pgstore

// Diagnostic-only bridge for the E20-5 disposable benchmark. Not for shipment.
import (
    "context"

    "github.com/jackc/pgx/v5"

    "github.com/fetburner/rokuban/internal/store"
)

func ProbeE202564ShelvesSQL(f store.RecordingFilter, name string, scoped bool) (string, []any, error) {
    sql,args := buildRecordingShelvesQueryForAssetProbe(f,name,scoped)
    return sql,args,nil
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
