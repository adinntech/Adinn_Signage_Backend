<?php require_once __DIR__.'/_common.php';
/* Inhouse Allowance - second step after the first part payment (mailtype "allowance_balance").
   The first mail (mailtype "allowance") got the full amount approved by CMD but released only a part; the rest is on hold.
   Once the bills are verified, this mail asks for the rest, or for an extra amount, or reports an excess to adjust.
   The CRM sends only data; every total is worked out here from the four numbers if it is not sent.
   settlement = {
     kind:'balance'|'extra'|'recover',
     project:{client,code,orderNo,period,shopCount,name}, employee:{name,employeeId},
     account:{bank,holder,number,ifsc,mobile},
     approvedValue (CMD approved), releasedValue (paid so far), billsValue (verified bills),
     releases:[{date,reference,note,amount,amountValue}]   optional, the payments already made
     bills:[{no,date,description,amount,amountValue,status}] optional, the verified bills
     reason:'text'                                          extra only, why the bills are higher
   }
   balance : release the held balance (bills within the approved amount; an unused part is closed).
   extra   : bills are above the approved amount; CMD is asked to approve the extra (reply APPROVED / NOT APPROVED).
   recover : bills are lower than the amount already released; the excess is adjusted / recovered. */
$s=is_array($data['settlement']??null)?$data['settlement']:[];
$kind=in_array(($s['kind']??''),['balance','extra','recover'],true)?$s['kind']:'balance';
$p=is_array($s['project']??null)?$s['project']:[];
$emp=is_array($s['employee']??null)?$s['employee']:[];
$acc=is_array($s['account']??null)?$s['account']:[];
$releases=array_values(array_filter(is_array($s['releases']??null)?$s['releases']:[],'is_array'));
$bills=array_values(array_filter(is_array($s['bills']??null)?$s['bills']:[],'is_array'));

if(!function_exists('inr')){function inr($v):string{
 $n=round((float)$v,2);$neg=$n<0;$str=number_format(abs($n),2,'.','');
 [$i,$d]=explode('.',$str);$last=substr($i,-3);$rest=strlen($i)>3?substr($i,0,-3):'';
 if($rest!=='')$last=preg_replace('/\B(?=(\d{2})+(?!\d))/',',',$rest).','.$last;
 return ($neg?'-':'').'₹'.$last.'.'.$d;
}}
$num=function($v):float{return is_numeric($v)?(float)$v:(float)preg_replace('/[^\d.]/','',(string)$v);};
$sumOf=function(array $list,string $key='amount')use($num):float{$t=0.0;foreach($list as $r){$t+=isset($r[$key.'Value'])&&is_numeric($r[$key.'Value'])?(float)$r[$key.'Value']:$num($r[$key]??0);}return $t;};

$approved=$num($s['approvedValue']??0);
$released=isset($s['releasedValue'])?$num($s['releasedValue']):$sumOf($releases);
$billsTotal=isset($s['billsValue'])?$num($s['billsValue']):$sumOf($bills);

$within=min($billsTotal,$approved);                 /* bills that CMD already approved */
$extra=max(0.0,$billsTotal-$approved);              /* bills above the approval */
$heldLeft=max(0.0,$approved-$released);             /* approved but still on hold */
$balanceDue=max(0.0,$within-$released);             /* release now (balance) */
$closed=max(0.0,$approved-max($billsTotal,$released)); /* approved but not needed: closed */
$returned=$num($s['returnedValue']??0);              /* already given back by the person */
$recover=max(0.0,$released-$billsTotal-$returned);   /* still to be returned */

/* Several inhouse persons on one project: settlement.people = [{employee, account, approvedValue, releasedValue, billsValue, returnedValue}].
   Each person is worked out separately (never netted against another person), then an overall summary. */
$people=array_values(array_filter(is_array($s['people']??null)?$s['people']:[],'is_array'));
if($people){
 $rowsSum=[];$tot=['approved'=>0.0,'released'=>0.0,'bills'=>0.0,'give'=>0.0,'back'=>0.0];
 foreach($people as $one){
  $e=is_array($one['employee']??null)?$one['employee']:[];
  $ap=$num($one['approvedValue']??0);$rl=$num($one['releasedValue']??0);$bl=$num($one['billsValue']??0);
  $give=($kind==='extra'&&$bl>$ap)?max(0.0,$bl-$rl):max(0.0,min($bl,$ap)-$rl);
  $back=max(0.0,$rl-$bl-$num($one['returnedValue']??0));
  $rowsSum[]=['name'=>(string)($e['name']??''),'id'=>(string)($e['employeeId']??''),'approved'=>$ap,'released'=>$rl,'bills'=>$bl,'give'=>$give,'back'=>$back,'over'=>$kind==='extra'?0.0:max(0.0,$bl-$ap),'account'=>is_array($one['account']??null)?$one['account']:[]];
  $tot['approved']+=$ap;$tot['released']+=$rl;$tot['bills']+=$bl;$tot['give']+=$give;$tot['back']+=$back;
 }
 $titles=['balance'=>'Inhouse Allowance - Balance Release Request','extra'=>'Inhouse Allowance - Extra Amount Approval','recover'=>'Inhouse Allowance - Excess Amount Return'];
 pageStart($titles[$kind],'',$config,'tag',(string)($data['requestId']??''));
 noteBlock($data,'Message');
 echo card('Project Details',rowsHtml([['','Client',$p['client']??''],['','Project Code',$p['code']??''],['','Order No.',$p['orderNo']??''],['','Recce Period',$p['period']??''],['','Total Shops',$p['shopCount']??''],['','Project',$p['name']??'']]));
 $cell=function(string $t,bool $head=false,string $al='right',string $col=MAIL_INK):string{return '<td align="'.$al.'" valign="top" style="padding:9px 6px;border-bottom:1px solid #ececec;font-size:'.($head?'10.5px;font-weight:700;text-transform:uppercase;background:#f5f5f5':'12px').';color:'.$col.'">'.esc($t).'</td>';};
 foreach($rowsSum as $i=>$r){
  $b='<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'.$cell('Released',true,'left').$cell('Spent (Bills)',true).$cell('To Release',true).$cell('To Return',true).'</tr><tr>'.$cell(inr($r['released']),false,'left').$cell(inr($r['bills'])).$cell(inr($r['give']),false,'right','#166534').$cell(inr($r['back']),false,'right',MAIL_ACCENT).'</tr></table>';
  if($r['back']>0)$b.='<div style="padding:9px 8px;font-size:12.5px;color:#7f1d1d"><strong>'.esc($r['name']).' has to return '.esc(inr($r['back'])).'.</strong></div>';
  if($r['over']>0)$b.='<div style="padding:9px 8px;font-size:12px;color:#b45309">Bills are '.esc(inr($r['over'])).' above the approved amount. This needs a separate approval.</div>';
  $acc=$r['account'];
  if($r['give']>0)$b.=rowsHtml([['','Bank',$acc['bank']??''],['','Account Holder',$acc['holder']??''],['','Account Number',$acc['number']??''],['','IFSC Code',$acc['ifsc']??''],['','Mobile Number',$acc['mobile']??'']]);
  echo card(($i+1).'. '.$r['name'].($r['id']!==''?' ('.$r['id'].')':''),$b);
 }
 $o='<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'.$cell('Person',true,'left').$cell('Approved',true).$cell('Released',true).$cell('Spent',true).$cell('To Release',true).$cell('To Return',true).'</tr>';
 foreach($rowsSum as $r)$o.='<tr>'.$cell($r['name'],false,'left').$cell(inr($r['approved'])).$cell(inr($r['released'])).$cell(inr($r['bills'])).$cell(inr($r['give'])).$cell(inr($r['back'])).'</tr>';
 $o.='<tr>'.$cell('Overall Total',true,'left').$cell(inr($tot['approved']),true).$cell(inr($tot['released']),true).$cell(inr($tot['bills']),true).$cell(inr($tot['give']),true,'right','#166534').$cell(inr($tot['back']),true,'right',MAIL_ACCENT).'</tr></table>';
 echo card('Overall Amount Summary',$o);
 attachmentsCard($data,'Attachments','','','Bills and the verification sheet');
 if($kind==='extra')replyChoices();
 noteBar('Total to release: '.inr($tot['give']).'. Total to be returned: '.inr($tot['back']).'. Please check and confirm by replying to this email, keeping the Request ID in the subject.');
 pageEnd('Regards,','Recce Operations Team',$config);
 return;
}

if($kind==='extra'){
 $title='Inhouse Allowance - Extra Amount Approval';$sub='The verified bills are above the amount approved by CMD. Please approve the extra amount.';
 $typeLabel='Extra Amount';$headLabel='Extra Amount Requested';$headline=$extra;$headBg='#fff7e6';$headBd='#f5d9a3';
}elseif($kind==='recover'){
 $title='Inhouse Allowance - Excess Amount Return';$sub='The verified bills are lower than the amount already released. The excess has to be returned.';
 $typeLabel='Excess Return';$headLabel='Amount to Return';$headline=$recover;$headBg='#fdf2f2';$headBd='#f3c9cc';
}else{
 $title='Inhouse Allowance - Balance Release Request';$sub='The bills are verified. Please release the balance that was kept on hold.';
 $typeLabel='Balance Release';$headLabel='Balance to Release';$headline=$balanceDue;$headBg='#e8f5ec';$headBd='#bfe3c9';
}
pageStart($title,'',$config,'tag',(string)($data['requestId']??''));

/* A message written on the CRM mail screen (cleaned to simple tags by index_signage.php); no default text under the title. */
if(!empty($data['bodyHtml'])){echo '<div style="font-size:13px;line-height:1.7;color:'.MAIL_INK.';margin:0 0 14px">'.$data['bodyHtml'].'</div>';}

/* 1. Project details */
echo card('Project Details',rowsHtml([
 ['','Client',$p['client']??''],
 ['','Project Code',$p['code']??''],
 ['','Order No.',$p['orderNo']??''],
 ['','Recce Period',$p['period']??''],
 ['','Total Shops',($p['shopCount']??'')!==''?$p['shopCount']:($p['shops']??'')],
 ['','Project',$p['name']??''],
 ['','Employee',$emp['name']??''],
 ['','Employee ID',$emp['employeeId']??''],
]));

/* 2. Four figures at a glance: approved, released, bills, and this request */
$tile=function(string $label,string $val,string $bg='#f7f7f7',string $bd='#e5e5e5',string $col=MAIL_NAVY):string{
 return '<td width="25%" valign="top" style="background:'.$bg.';border:1px solid '.$bd.';border-radius:8px;padding:11px 12px"><div style="font-size:10.5px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:'.MAIL_MUTED.'">'.esc($label).'</div><div style="font-size:17px;font-weight:700;margin-top:3px;color:'.$col.'">'.esc($val).'</div></td>';
};
echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin:0 -6px 8px;width:calc(100% + 12px)"><tr>'
 .$tile('Approved by CMD',inr($approved))
 .$tile('Released so far',inr($released))
 .$tile('Bills Verified',inr($billsTotal))
 .$tile($headLabel,inr($headline),$headBg,$headBd,MAIL_ACCENT)
 .'</tr></table>';

/* 3. How the amount is worked out */
$line=function(string $label,string $val,bool $total=false,string $note=''):string{
 $bg=$total?'background:#f2f2f2;':'';$w=$total?'font-weight:700;':'';
 return '<tr><td style="padding:9px 10px;border-bottom:1px solid #ececec;font-size:12.5px;color:'.MAIL_INK.';'.$bg.$w.'">'.esc($label).($note!==''?'<div style="font-size:11px;font-weight:400;color:'.MAIL_MUTED.'">'.esc($note).'</div>':'').'</td><td align="right" valign="top" style="padding:9px 10px;border-bottom:1px solid #ececec;font-size:12.5px;color:'.($total?MAIL_ACCENT:MAIL_INK).';'.$bg.$w.'">'.esc($val).'</td></tr>';
};
$sum='<table role="presentation" width="100%" cellpadding="0" cellspacing="0">';
if($kind==='extra'){
 $sum.=$line('Approved by CMD',inr($approved));
 $sum.=$line('Bills verified',inr($billsTotal));
 $sum.=$line('Balance on hold (already approved)',inr($heldLeft),false,'Approved earlier, kept on hold after the first release of '.inr($released));
 $sum.=$line('Extra over the approved amount',inr($extra),false,'Needs CMD approval');
 $sum.=$line('Total to release after approval',inr($heldLeft+$extra),true);
}elseif($kind==='recover'){
 $sum.=$line('Released earlier',inr($released));
 $sum.=$line('Bills verified',inr($billsTotal));
 if($returned>0)$sum.=$line('Less: already returned',inr(-$returned));
 $sum.=$line('Amount to be returned',inr($recover),true,'Released amount minus the amount spent');
 if($closed>0)$sum.=$line('Approved but not needed',inr($closed),false,'Closed, no payment');
}else{
 $sum.=$line('Approved by CMD',inr($approved));
 $sum.=$line('Bills verified',inr($billsTotal));
 $sum.=$line('Eligible amount',inr($within),false,'Lower of the approved amount and the verified bills');
 $sum.=$line('Less: released earlier',inr(-$released));
 $sum.=$line('Balance to release now',inr($balanceDue),true);
 if($closed>0)$sum.=$line('Approved but not needed',inr($closed),false,'Closed, no payment');
}
echo card('Amount Details',$sum.'</table>');

if($kind==='extra'&&trim((string)($s['reason']??''))!=='')echo card('Reason for Extra Amount','<div style="font-size:13px;line-height:1.7;color:'.MAIL_INK.';padding:8px 8px 4px">'.nl2br(esc($s['reason'])).'</div>');

/* 4. Payments already made, and the verified bills */
$th=function(string $t,string $al='right'):string{return '<td align="'.$al.'" style="padding:9px 8px;font-size:11px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:'.MAIL_MUTED.';background:#f5f5f5;border-bottom:1px solid #d1d5db">'.esc($t).'</td>';};
$td=function(string $t,string $al='left',string $x=''):string{return '<td align="'.$al.'" valign="top" style="padding:9px 8px;border-bottom:1px solid #f0f1f3;font-size:12.5px;color:'.MAIL_INK.';'.$x.'">'.esc($t).'</td>';};
$money=function(array $r)use($num):string{return inr(isset($r['amountValue'])&&is_numeric($r['amountValue'])?(float)$r['amountValue']:$num($r['amount']??0));};
if($releases){
 $b='<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'.$th('Sr.No','left').$th('Date','left').$th('Reference','left').$th('Note','left').$th('Amount').'</tr>';
 foreach($releases as $i=>$r)$b.='<tr>'.$td((string)($i+1)).$td((string)($r['date']??'')).$td((string)($r['reference']??'')).$td((string)($r['note']??'')).$td($money($r),'right','font-weight:600').'</tr>';
 $b.='<tr><td colspan="4" align="right" style="padding:10px 8px;font-size:12.5px;font-weight:700;background:#f2f2f2">Total released</td><td align="right" style="padding:10px 8px;font-size:13px;font-weight:700;color:'.MAIL_ACCENT.';background:#f2f2f2">'.esc(inr($released)).'</td></tr></table>';
 echo card('Payments Already Released',$b);
}
if($bills){
 $b='<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'.$th('Sr.No','left').$th('Date','left').$th('Description','left').$th('Status','left').$th('Amount').'</tr>';
 foreach($bills as $i=>$r)$b.='<tr>'.$td((string)($r['no']??($i+1))).$td((string)($r['date']??'')).$td((string)($r['description']??'')).$td((string)($r['status']??'Verified')).$td($money($r),'right','font-weight:600').'</tr>';
 $b.='<tr><td colspan="4" align="right" style="padding:10px 8px;font-size:12.5px;font-weight:700;background:#f2f2f2">Total verified bills</td><td align="right" style="padding:10px 8px;font-size:13px;font-weight:700;color:'.MAIL_ACCENT.';background:#f2f2f2">'.esc(inr($billsTotal)).'</td></tr></table>';
 echo card('Verified Bills',$b);
}

/* 5. Bank details (only when money is going out) */
if($kind!=='recover'){
 $bank='';
 if(trim((string)($acc['number']??''))==='')$bank.='<div style="padding:8px 10px;margin:0 6px 8px;border-radius:6px;background:#fef2f2;color:#b91c1c;font-size:12.5px;font-weight:700">Account details not saved yet. Operations will share them.</div>';
 $bank.=rowsHtml([['','Bank',$acc['bank']??''],['','Account Holder',$acc['holder']??''],['','Account Number',$acc['number']??''],['','IFSC Code',$acc['ifsc']??''],['','Mobile Number',$acc['mobile']??'']]);
 echo card('Bank Details',$bank);
}

attachmentsCard($data,'Attachments','','','Bills and the verification sheet');

/* 6. What is asked */
if($kind==='extra'){
 replyChoices('Please reply to this email with exactly one of the following:');
 noteBar('APPROVED releases the extra '.inr($extra).' together with the balance on hold. NOT APPROVED releases only the approved balance. Please keep the Request ID in the subject.');
}elseif($kind==='recover'){
 echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 12px;background:#fdf2f2;border:1px solid #f3c9cc;border-radius:9px"><tr><td style="padding:13px 16px;font-size:12.5px;line-height:1.6;color:#7f1d1d"><div style="font-size:14px;font-weight:700">'.esc((string)($emp['name']??'The employee')).' has to return '.esc(inr($recover)).'</div>Released '.esc(inr($released)).', spent '.esc(inr($billsTotal)).'. Please check that the amount is received and reply to this email with the confirmation, keeping the Request ID.</td></tr></table>';
}else{
 echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 12px;background:#e8f5ec;border:1px solid #bfe3c9;border-radius:9px"><tr><td style="padding:13px 16px;font-size:12.5px;line-height:1.6;color:#14532d"><div style="font-size:14px;font-weight:700">Approved by CMD. Balance of '.esc(inr($balanceDue)).' to be released under Suspense Account.</div>Please process the payment and keep the Request ID in the payment confirmation reply.</td></tr></table>';
}
pageEnd('Regards,','Recce Operations Team',$config);
