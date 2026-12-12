<?php require_once __DIR__.'/_common.php';
/* In-house Labour Food Allowance & Transport Expenses Request (own template: no other mail uses it).
   The CRM sends only data (allowance.*); the table and the account details are laid out here. */
$a=is_array($data['allowance']??null)?$data['allowance']:[];
$emp=is_array($a['employee']??null)?$a['employee']:[];
$p=is_array($a['project']??null)?$a['project']:[];
$rows=is_array($a['rows']??null)?$a['rows']:[];
$acc=is_array($a['account']??null)?$a['account']:[];

pageStart('Labour Food Allowance & Transport Expenses Request','Kindly approve the on-site labour food and travel allowance below.',$config,'tag');
chips($data,'Allowance');

/* The message written on the CRM mail screen (cleaned to simple tags by index_signage.php); the default wording is the fallback. */
if(!empty($data['bodyHtml'])){echo '<div style="font-size:13px;line-height:1.7;color:'.MAIL_INK.';margin:0 0 14px">'.$data['bodyHtml'].'</div>';}
else{
 para('Dear Sir/Madam,');
 para('Kindly approve the onsite Labour Food &amp; travel allowance for <strong>'.esc(trim(($p['code']??'').' - '.($p['name']??''),' -')).'</strong>'.(($p['shops']??'')!==''?' = <strong>'.esc($p['shops']).'</strong>':'').'.');
}

$th=function(string $t,string $al='left'):string{return '<td align="'.$al.'" style="padding:8px 6px;font-size:11px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:'.MAIL_MUTED.';border-bottom:1px solid #d1d5db">'.esc($t).'</td>';};
$td=function($v,string $al='left',string $extra=''):string{return '<td align="'.$al.'" valign="top" style="padding:9px 6px;border-bottom:1px solid #f0f1f3;font-size:12.5px;color:'.MAIL_INK.';'.$extra.'">'.esc($v).'</td>';};
$t='<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'.$th('Sr.No').$th('From Date').$th('To Date').$th('Labour / Description').$th('No of Days','right').$th('Allowance / Day','right').$th('Amount','right').'</tr>';
foreach($rows as $r){if(!is_array($r))continue;
 $t.='<tr>'.$td($r['no']??'').$td($r['from']??'').$td($r['to']??'').$td($r['description']??'').$td($r['days']??'','right').$td($r['perDay']??'','right').$td($r['amount']??'','right','font-weight:600').'</tr>';
}
$t.='<tr><td colspan="6" align="right" style="padding:10px 6px;font-size:12.5px;font-weight:700;color:'.MAIL_INK.'">Total amount</td><td align="right" style="padding:10px 6px;font-size:13px;font-weight:700;color:'.MAIL_ACCENT.'">'.esc($a['total']??'').'</td></tr></table>';
echo card('Labour Food Allowance &amp; Transport Expenses',$t);

echo card('Account Details',rowsHtml([
 ['','Name',$acc['name']??''],
 ['','Mobile Number',$acc['mobile']??''],
 ['','Account Holder Name',$acc['holder']??''],
 ['','Account Number',$acc['number']??''],
 ['','IFSC Code',$acc['ifsc']??''],
 ['','Bank Name',$acc['bank']??''],
]));

echo card('Requested For',rowsHtml([
 ['','Employee',$emp['name']??''],
 ['','Employee ID',$emp['employeeId']??''],
 ['','Requested by',$a['requestedBy']??''],
]));

attachmentsCard($data,'Attachments');
noteBar('Please process the payment under the Suspense Account and keep the Request ID in the subject of your reply.');
pageEnd('Regards,','Recce Operations Team',$config);
