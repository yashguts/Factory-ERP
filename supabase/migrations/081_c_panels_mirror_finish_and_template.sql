-- 2026-12-31 (owner). Record of data changes run via MCP execute_sql.
-- Sections 1 and 2 are run AFTER the matching app code is live (dry-run
-- verified: stock per warehouse, transactions, cabin-job, program and BOM
-- totals identical before/after; 792 duplicates retired, 1,023 renamed).
--
-- 1. "C" PANELS: P2C-350 and P2-350 (all P-numbers, all widths) are the same
--    panel — the C means nothing. Merged into the name without the C.
-- 2. MIRROR SHEET: the 069 merge (2026-08-28) renamed items to "White Silver
--    Mirror" but left items.finish on the old spellings, and the finish fan-out
--    list kept re-creating "Mirror" / "Grade 430 Mirror" / "White Mirror
--    Silver". Names AND finishes are now canonical; the app writes through
--    lib/cabin/finish-alias.ts so neither can come back.
-- Rollback data: panel_merge_backup_20261231 (one row per touched record).
--
-- 3. PACKING QUANTITIES inflated by the old "add the sent quantity again" bug:
--    92 lines / 52 BOM totals in 14 jobs with nothing sent yet were corrected.
--    Rollback data: packing_qty_fix_backup_20261231.
--
-- Also this day: canopy items are MS / GI only, so 150 unused designer-finish
-- canopy items were deactivated; and the packing template gained Template
-- Channel, Under Machine Rubber Pad 95x95x8 + 40x40x8, Split Pin, Header Door
-- Motor, Header Door Drive and Cabin Rubber Pad Compression Spring (blank lines
-- added to existing lists too).

create table if not exists panel_merge_backup_20261231 (
  id bigint generated always as identity primary key,
  tbl text not null, row_id uuid, action text not null,
  keeper_id uuid, row_data jsonb not null,
  backed_up_at timestamptz not null default now()
);
alter table panel_merge_backup_20261231 enable row level security;

create or replace function canon_tmp(n text) returns text language sql immutable as $f$
  select trim(regexp_replace(regexp_replace(
    regexp_replace(
      regexp_replace(
        regexp_replace(n, '^(P[0-9]+)C[ -]+([0-9])', '\1-\2', 'i'),
        'GLAWhite Silver Mirror', 'GLASS White Silver Mirror'),
      '(white mirror silver|white silver mirror|grade 430 mirror)', 'White Silver Mirror', 'i'),
    '(?<!(gold|golden|black|silver|linen|hairline|etching) )\mmirror\M(?! *etch)', 'White Silver Mirror', 'i'),
    '(·|BIG|BACK-150) SS White Silver Mirror$', '\1 SS 430 White Silver Mirror'))
$f$;
revoke execute on function canon_tmp(text) from public, anon, authenticated;

begin;
create temp table m on commit drop as
with a as (select i.id, i.code, i.name, canon_tmp(i.name) nn from items i where i.is_active),
b as (select *, lower(regexp_replace(regexp_replace(nn,'^(P[0-9]+) +([0-9])','\1-\2','i'),'\s+',' ','g')) k,
             nn is distinct from trim(name) chg from a),
g as (select * from b where k in (select k from b where chg)),
r as (select g.*, (select count(*) from operation_outputs o where o.item_id=g.id)
               + (select count(*) from cabin_job_lines o where o.item_id=g.id)
               + (select count(*) from inventory_transactions o where o.item_id=g.id) refs from g),
s as (select *, row_number() over (partition by k order by chg, refs desc, code) rk from r)
select s.*, first_value(id) over (partition by k order by rk) kid from s;
create index on m(id);
create temp table lo on commit drop as select id, kid from m where rk > 1;
create index on lo(id);

-- backup
insert into panel_merge_backup_20261231(tbl,row_id,action,keeper_id,row_data)
select 'items', i.id, case when l.id is null then 'update' else 'retire' end, l.kid, to_jsonb(i)
from items i left join lo l on l.id=i.id
where i.id in (select id from m) or i.family ~* '^P[0-9]+C[ -]+[0-9]' or i.finish ~* '^(ss )?(white )?(silver )?(grade 430 )?mirror( silver)?( touch)?$';
insert into panel_merge_backup_20261231(tbl,row_id,action,keeper_id,row_data)
select 'operation_outputs',x.id,'repoint',l.kid,to_jsonb(x) from operation_outputs x join m on m.id=x.item_id left join lo l on l.id=x.item_id
union all select 'cabin_job_lines',x.id,'repoint',l.kid,to_jsonb(x) from cabin_job_lines x join lo l on l.id=x.item_id
union all select 'inventory_transactions',x.id,'repoint',l.kid,to_jsonb(x) from inventory_transactions x join lo l on l.id=x.item_id
union all select 'inventory',x.id,'merge',l.kid,to_jsonb(x) from inventory x join m on m.id=x.item_id left join lo l on l.id=x.item_id
union all select 'cabin_program_outputs',x.id,'update',l.kid,to_jsonb(x) from cabin_program_outputs x left join lo l on l.id=x.item_id
union all select 'cabin_program_finishes',null,'update',null,to_jsonb(x) from cabin_program_finishes x
union all select 'operations',x.id,'update',null,jsonb_build_object('material_label',x.material_label) from operations x where x.material_label ~* 'white mirror silver';

-- references
update cabin_job_lines x set item_id=l.kid from lo l where x.item_id=l.id;
update inventory_transactions x set item_id=l.kid from lo l where x.item_id=l.id;
update cabin_program_outputs x set item_id=l.kid from lo l where x.item_id=l.id;
update operation_outputs x set item_id=l.kid from lo l where x.item_id=l.id;
-- a program that listed both names now lists one part twice: add them up
with d as (select x.id, sum(qty_per_run) over w tot, row_number() over (partition by operation_id,item_id,role order by sort_order,id) rn, count(*) over w c
           from operation_outputs x where item_id in (select kid from lo) window w as (partition by operation_id,item_id,role)),
u as (update operation_outputs x set qty_per_run=d.tot from d where d.id=x.id and d.rn=1 and d.c>1 returning 1)
delete from operation_outputs x using d where d.id=x.id and d.rn>1;

-- stock: one balance per warehouse on the surviving item
insert into inventory(item_id,warehouse_id,quantity)
select l.kid, v.warehouse_id, sum(v.quantity) from inventory v join lo l on l.id=v.item_id group by 1,2
on conflict (item_id,warehouse_id) do update set quantity = inventory.quantity + excluded.quantity;
delete from inventory v using lo l where v.item_id=l.id;

-- retire first (active names are unique), then rename
update items i set is_active=false from lo l where i.id=l.id;
update items i set name=regexp_replace(m.nn,'\s+',' ','g'), lookup_key=regexp_replace(m.nn,'\s+',' ','g'),
  category_id = coalesce((select c2.id from item_categories c join item_categories c2 on c2.parent_id=c.parent_id
     where c.id=i.category_id and c.name ~ '^P[0-9]+$' and c2.name=upper(substring(m.nn from '^(P[0-9]+)-')) limit 1), i.category_id)
from m where m.id=i.id and m.rk=1 and (m.chg or m.nn ~* '^P[0-9]+-');
update items set family=regexp_replace(family,'^(P[0-9]+)C[ -]+([0-9])','\1-\2','i') where is_active and family ~* '^P[0-9]+C[ -]+[0-9]';
update items set finish=case when name ~* 'rose gold mirror$' then 'Rose Gold Mirror' when name ~* 'golden mirror$' then 'Golden Mirror' when name ~* 'black mirror$' then 'Black Mirror' when finish ~* 'touch$' then 'White Silver Mirror Touch' else 'White Silver Mirror' end
 where is_active and finish ~* '^(ss )?(white |silver |white silver |grade 430 )?mirror( silver)?( touch)?$';
update cabin_program_outputs set family=regexp_replace(family,'^(P[0-9]+)C[ -]+([0-9])','\1-\2','i'), label=canon_tmp(label)
 where family ~* '^P[0-9]+C[ -]+[0-9]' or label ~* '^P[0-9]+C[ -]+[0-9]|mirror';
delete from cabin_program_finishes a where a.finish in ('Mirror','Grade 430 Mirror','White Mirror Silver')
 and exists(select 1 from cabin_program_finishes b where b.cabin_program_id=a.cabin_program_id and b.finish='White Silver Mirror');
delete from cabin_program_finishes a using cabin_program_finishes b where a.cabin_program_id=b.cabin_program_id
 and a.finish in ('Mirror','Grade 430 Mirror','White Mirror Silver') and b.finish in ('Mirror','Grade 430 Mirror','White Mirror Silver') and a.ctid>b.ctid;
update cabin_program_finishes set finish='White Silver Mirror' where finish in ('Mirror','Grade 430 Mirror','White Mirror Silver');
update operations set material_label=regexp_replace(material_label,'white mirror silver','White Silver Mirror','i') where material_label ~* 'white mirror silver';
commit;
drop function canon_tmp(text);
