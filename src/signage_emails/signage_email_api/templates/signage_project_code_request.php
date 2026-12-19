<?php require_once __DIR__.'/_common.php';
$c=is_array($data['client']??null)?$data['client']:[];$p=is_array($data['project']??null)?$data['project']:[];

$hasDetails=is_array($data['details']['sections']??null)&&count($data['details']['sections'])>0;

pageStart('Project Code Creation Request','',$config,'folder',(string)($data['requestId']??''));

if($hasDetails){
 detailsCards($data);
}else{
 echo card('Project Details',rowsHtml([
  ['','Client Name',$c['clientName']??''],
  ['','Client Code',($c['clientCode']??'')!==''?$c['clientCode'].' (existing)':''],
  ['','Project Name',$p['projectName']??''],
  ['','Project Type',$p['projectType']??''],
  ['','Location',$p['location']??''],
  ['','Start Date',$p['startDate']??''],
  ['','End Date',$p['endDate']??''],
  ['','Business Unit',$p['businessUnit']??''],
  ['','Description',$p['description']??''],
  ['','Remarks',$p['remarks']??''],
 ]),'','','',null,'building');
}

if($hasDetails)noteBlock($data,'Note from '.(($data['source']??'')!==''?$data['source']:'Client Servicing'));
else messageBlock($data);
attachmentsCard($data,'Project Documents');

actionBox('Please reply to this email with the generated code.','','');
pageEnd('Regards,','Client Service Team – Signage',$config,false);
