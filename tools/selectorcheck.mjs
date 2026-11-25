import { ethers } from 'ethers';

const real = 'createLaunchAndBuy((address,(address,address,uint16,bool)[],string,string,string,bytes32,address,uint64,uint64,bool,string[],string[],(uint32,uint32,uint32,uint32,uint32,uint32,uint256),address,address,bool),(address,uint256,uint256,bytes))';
const ours = 'createLaunchAndBuy((address,(address,address,uint16,bool)[],string,string,string,bytes32,address,uint64,uint64,bool,string[],string[],(uint32,uint32,uint32,uint32,uint32,uint32,uint32),address,address,bool),(address,uint256,uint256,bytes))';

console.log('real  selector', ethers.utils.id(real).slice(0, 10));
console.log('ours  selector', ethers.utils.id(ours).slice(0, 10));
console.log('expected on-chain selector 0x527abb34');
